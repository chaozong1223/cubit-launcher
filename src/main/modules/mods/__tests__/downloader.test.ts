import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AppError } from '@shared/errors'
import { JobCancelledError } from '../../../core/job/kernel'
import { nodeFsPort } from '../../../core/ports'
import {
  createHttpsDownloader,
  downloadVerified,
  MAX_PACK_FILE_BYTES,
  PACK_CHUNK_THRESHOLD_BYTES,
  planPackChunkRanges,
  sha512,
  type FileDownloader,
} from '../downloader'
import {
  downloadCurseForgeFiles,
  downloadMrpackFiles,
  type CurseManifest,
  type MrpackIndex,
} from '../modpack'

function findOpenssl(): string | null {
  const candidates = [
    process.env.OPENSSL_BIN,
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
  ].filter((candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0)
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['version'], { stdio: 'ignore' })
      return candidate
    } catch {
      // Try the next candidate.
    }
  }
  return null
}

const openssl = findOpenssl()
const tlsDir = openssl ? fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-pack-tls-')) : null
let credentials: { key: Buffer; cert: Buffer } | null = null
if (openssl && tlsDir) {
  const keyPath = path.join(tlsDir, 'key.pem')
  const certPath = path.join(tlsDir, 'cert.pem')
  execFileSync(
    openssl,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '2',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  )
  credentials = { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }
}

function requireCredentials(): { key: Buffer; cert: Buffer } {
  if (!credentials) throw new Error('openssl is required for the TLS chunked-download tests')
  return credentials
}

const agentOptions = (https.globalAgent as unknown as { options: Record<string, unknown> }).options
let previousRejectUnauthorized: unknown

beforeAll(() => {
  previousRejectUnauthorized = agentOptions.rejectUnauthorized
  // The test server uses a throwaway self-signed certificate for 127.0.0.1.
  agentOptions.rejectUnauthorized = false
})

afterAll(() => {
  if (previousRejectUnauthorized === undefined) delete agentOptions.rejectUnauthorized
  else agentOptions.rejectUnauthorized = previousRejectUnauthorized
  if (tlsDir) fs.rmSync(tlsDir, { recursive: true, force: true })
})

type RangeMode = 'honour' | 'ignore' | 'chunks-ignore'

async function startRangeServer(payload: Buffer, mode: RangeMode = 'honour', chunkDelayMs = 0) {
  const requests: string[] = []
  let activeChunks = 0
  let maxActiveChunks = 0
  const server = https.createServer(requireCredentials(), (req, res) => {
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined
    requests.push(rangeHeader ?? 'full')
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end()
      return
    }
    const fullResponse = (): void => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(payload.length),
        'Accept-Ranges': 'bytes',
      })
      res.end(payload)
    }
    if (mode === 'ignore' || !rangeHeader) {
      fullResponse()
      return
    }
    const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)
    if (!match) {
      fullResponse()
      return
    }
    const start = Number(match[1])
    const end = Math.min(Number(match[2]), payload.length - 1)
    if (mode === 'chunks-ignore' && start > 0) {
      fullResponse()
      return
    }
    if (start === 0 && end === 0) {
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes 0-0/${payload.length}`,
        'Content-Length': '1',
        'Accept-Ranges': 'bytes',
      })
      res.end(payload.subarray(0, 1))
      return
    }
    activeChunks += 1
    maxActiveChunks = Math.max(maxActiveChunks, activeChunks)
    let counted = false
    const releaseChunk = (): void => {
      if (counted) return
      counted = true
      activeChunks -= 1
    }
    res.on('finish', releaseChunk)
    res.on('close', releaseChunk)
    const respond = (): void => {
      if (res.destroyed || res.writableEnded) return
      try {
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': String(end - start + 1),
          'Accept-Ranges': 'bytes',
        })
        res.end(payload.subarray(start, end + 1))
      } catch {
        // The client aborted while the chunk was waiting for its delay.
      }
    }
    if (chunkDelayMs > 0) setTimeout(respond, chunkDelayMs)
    else respond()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `https://127.0.0.1:${port}/file.bin`,
    requests,
    get maxActiveChunks() {
      return maxActiveChunks
    },
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('planPackChunkRanges', () => {
  it('allows single pack files up to 512 MiB so legit large resource packs fit', () => {
    // 方可梦 2.2 ships a 341,632,899-byte resource pack; the old 256 MiB cap
    // failed the import near the end.
    expect(MAX_PACK_FILE_BYTES).toBeGreaterThanOrEqual(512 * 1024 * 1024)
    expect(planPackChunkRanges(341_632_899)).toHaveLength(6)
  })

  it('splits only files >= 4 MiB into 2 MiB+ ranges, at most 6 pieces, covering the whole file', () => {
    expect(planPackChunkRanges(0)).toEqual([])
    expect(planPackChunkRanges(1024)).toEqual([{ start: 0, end: 1023 }])
    expect(planPackChunkRanges(PACK_CHUNK_THRESHOLD_BYTES - 1)).toEqual([
      { start: 0, end: PACK_CHUNK_THRESHOLD_BYTES - 2 },
    ])
    for (const size of [
      PACK_CHUNK_THRESHOLD_BYTES,
      PACK_CHUNK_THRESHOLD_BYTES + 1,
      10 * 1024 * 1024,
      64 * 1024 * 1024 + 17,
      256 * 1024 * 1024,
    ]) {
      const ranges = planPackChunkRanges(size)
      expect(ranges.length).toBeGreaterThanOrEqual(2)
      expect(ranges.length).toBeLessThanOrEqual(6)
      expect(ranges[0].start).toBe(0)
      expect(ranges[ranges.length - 1].end).toBe(size - 1)
      for (let index = 0; index < ranges.length; index += 1) {
        const range = ranges[index]
        expect(range.end).toBeGreaterThanOrEqual(range.start)
        expect(range.end - range.start + 1).toBeGreaterThanOrEqual(2 * 1024 * 1024)
        if (index > 0) expect(range.start).toBe(ranges[index - 1].end + 1)
      }
    }
    expect(planPackChunkRanges(PACK_CHUNK_THRESHOLD_BYTES)).toHaveLength(2)
    expect(planPackChunkRanges(10 * 1024 * 1024)).toHaveLength(5)
    expect(planPackChunkRanges(256 * 1024 * 1024)).toHaveLength(6)
  })
})

describe.skipIf(!credentials)('createHttpsDownloader chunked downloads', () => {
  it('fetches a 10 MiB file as parallel validated Range requests and reports byte progress', async () => {
    const payload = crypto.randomBytes(10 * 1024 * 1024 + 123)
    const server = await startRangeServer(payload, 'honour', 30)
    try {
      const downloader = createHttpsDownloader()
      expect(typeof downloader.downloadChunked).toBe('function')
      let received = 0
      const data = await downloader.downloadChunked!(server.url, 64 * 1024 * 1024, {
        onBytes: (delta) => {
          received += delta
        },
      })
      expect(data.equals(payload)).toBe(true)
      expect(sha512(data)).toBe(sha512(payload))
      expect(received).toBe(payload.length)

      const ranges = planPackChunkRanges(payload.length)
      expect(server.requests[0]).toBe('bytes=0-0')
      expect(server.requests).toHaveLength(1 + ranges.length)
      for (const range of ranges) {
        expect(server.requests).toContain(`bytes=${range.start}-${range.end}`)
      }
      expect(server.maxActiveChunks).toBeGreaterThanOrEqual(2)
    } finally {
      await server.close()
    }
  })

  it('falls back to one full GET when the server ignores Range on the probe (200 instead of 206)', async () => {
    const payload = crypto.randomBytes(5 * 1024 * 1024 + 7)
    const server = await startRangeServer(payload, 'ignore')
    try {
      const downloader = createHttpsDownloader()
      let received = 0
      const data = await downloader.downloadChunked!(server.url, 64 * 1024 * 1024, {
        onBytes: (delta) => {
          received += delta
        },
      })
      expect(data.equals(payload)).toBe(true)
      expect(received).toBe(payload.length)
      expect(server.requests).toEqual(['bytes=0-0', 'full'])
    } finally {
      await server.close()
    }
  })

  it('caps simultaneous range requests at 8 even when two large files download at once', async () => {
    const payload = crypto.randomBytes(10 * 1024 * 1024 + 11)
    const server = await startRangeServer(payload, 'honour', 40)
    try {
      const downloader = createHttpsDownloader()
      const [a, b] = await Promise.all([
        downloader.downloadChunked!(server.url, 64 * 1024 * 1024),
        downloader.downloadChunked!(server.url, 64 * 1024 * 1024),
      ])
      expect(a.equals(payload)).toBe(true)
      expect(b.equals(payload)).toBe(true)
      expect(server.maxActiveChunks).toBeLessThanOrEqual(8)
      expect(server.maxActiveChunks).toBeGreaterThanOrEqual(2)
    } finally {
      await server.close()
    }
  })

  it('falls back to one full GET when chunks stop honouring Range mid-download', async () => {
    const payload = crypto.randomBytes(10 * 1024 * 1024 + 5)
    const server = await startRangeServer(payload, 'chunks-ignore', 20)
    try {
      const downloader = createHttpsDownloader()
      const data = await downloader.downloadChunked!(server.url, 64 * 1024 * 1024)
      expect(data.equals(payload)).toBe(true)
      expect(server.requests[0]).toBe('bytes=0-0')
      expect(server.requests[server.requests.length - 1]).toBe('full')
    } finally {
      await server.close()
    }
  })

  it('rejects before starting any chunk when the real size exceeds maxBytes', async () => {
    const payload = crypto.randomBytes(5 * 1024 * 1024)
    const server = await startRangeServer(payload, 'honour')
    try {
      const downloader = createHttpsDownloader()
      const error = await downloader
        .downloadChunked!(server.url, 4 * 1024 * 1024)
        .then(() => null)
        .catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(AppError)
      expect((error as AppError).code).toBe('MODS.PACK_TOO_LARGE')
      expect(server.requests).toEqual(['bytes=0-0'])
    } finally {
      await server.close()
    }
  })

  it('aborts in-flight chunks when the import job is cancelled', async () => {
    const payload = crypto.randomBytes(10 * 1024 * 1024)
    const server = await startRangeServer(payload, 'honour', 120)
    try {
      const downloader = createHttpsDownloader()
      const controller = new AbortController()
      const pending = downloader.downloadChunked!(server.url, 64 * 1024 * 1024, {
        signal: controller.signal,
      })
      setTimeout(() => controller.abort(), 30)
      await expect(pending).rejects.toBeInstanceOf(JobCancelledError)
    } finally {
      await server.close()
    }
  })

  it('handles redirects for both the probe and the chunks', async () => {
    const payload = crypto.randomBytes(6 * 1024 * 1024 + 9)
    const target = await startRangeServer(payload, 'honour', 5)
    const redirector = https.createServer(requireCredentials(), (req, res) => {
      res.writeHead(302, { Location: target.url }).end()
    })
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', resolve))
    const { port } = redirector.address() as AddressInfo
    try {
      const downloader = createHttpsDownloader()
      const data = await downloader.downloadChunked!(
        `https://127.0.0.1:${port}/redirect.bin`,
        64 * 1024 * 1024,
      )
      expect(data.equals(payload)).toBe(true)
      expect(target.requests[0]).toBe('bytes=0-0')
      expect(target.maxActiveChunks).toBeGreaterThanOrEqual(2)
    } finally {
      redirector.closeAllConnections?.()
      await new Promise<void>((resolve) => redirector.close(() => resolve()))
      await target.close()
    }
  })
})

describe('downloadVerified with size hints', () => {
  it('chooses the chunked method only for known-large files and keeps fake downloaders working', async () => {
    const payload = Buffer.from('pretend this is a large archive')
    const hashes = { sha512: sha512(payload) }
    const calls: string[] = []
    const downloader: FileDownloader = {
      download: async () => {
        calls.push('single')
        return payload
      },
      downloadChunked: async () => {
        calls.push('chunked')
        return payload
      },
    }

    const small = await downloadVerified(downloader, ['https://cdn.example.invalid/a'], hashes, 64 * 1024 * 1024, {
      sizeHint: 1024,
    })
    expect(calls).toEqual(['single'])
    expect(small.url).toBe('https://cdn.example.invalid/a')
    expect(small.data.equals(payload)).toBe(true)

    calls.length = 0
    const big = await downloadVerified(
      downloader,
      ['https://cdn.example.invalid/b'],
      hashes,
      64 * 1024 * 1024,
      { sizeHint: PACK_CHUNK_THRESHOLD_BYTES },
    )
    expect(calls).toEqual(['chunked'])
    expect(big.url).toBe('https://cdn.example.invalid/b')
    expect(big.data.equals(payload)).toBe(true)

    // A custom downloader without the optional method is never forced to chunk.
    const plain: FileDownloader = {
      download: async () => payload,
    }
    const fallback = await downloadVerified(
      plain,
      ['https://cdn.example.invalid/c'],
      hashes,
      64 * 1024 * 1024,
      { sizeHint: PACK_CHUNK_THRESHOLD_BYTES },
    )
    expect(fallback.url).toBe('https://cdn.example.invalid/c')
  })
})

describe('modpack callers pass real size hints', () => {
  it('mrpack entries with fileSize >= 4 MiB use the chunked downloader', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-mrpack-chunk-'))
    try {
      const small = Buffer.from('small jar')
      const big = Buffer.from('big jar bytes')
      const calls: Array<{ url: string; chunked: boolean; hint?: number }> = []
      const downloader: FileDownloader = {
        download: async (url, _maxBytes, options) => {
          calls.push({ url, chunked: false, ...(options?.sizeHint !== undefined ? { hint: options.sizeHint } : {}) })
          return small
        },
        downloadChunked: async (url, _maxBytes, options) => {
          calls.push({ url, chunked: true, ...(options?.sizeHint !== undefined ? { hint: options.sizeHint } : {}) })
          return big
        },
      }
      const index: MrpackIndex = {
        formatVersion: 1,
        game: 'minecraft',
        versionId: '1.0.0',
        name: 'Chunk Test',
        files: [
          {
            path: 'mods/small.jar',
            hashes: { sha512: sha512(small) },
            downloads: ['https://cdn.example.invalid/small.jar'],
            fileSize: small.length,
          },
          {
            path: 'mods/big.jar',
            hashes: { sha512: sha512(big) },
            downloads: ['https://cdn.example.invalid/big.jar'],
            fileSize: 5 * 1024 * 1024,
          },
          {
            path: 'mods/unknown.jar',
            hashes: { sha512: sha512(small) },
            downloads: ['https://cdn.example.invalid/unknown.jar'],
          },
        ],
        dependencies: { minecraft: '1.20.1' },
      }
      const result = await downloadMrpackFiles(nodeFsPort(), dir, index, downloader, { concurrency: 1 })
      expect(result).toEqual({ downloaded: 3, skipped: 0 })
      expect(calls.find((call) => call.url.endsWith('/big.jar'))).toMatchObject({
        chunked: true,
        hint: 5 * 1024 * 1024,
      })
      expect(calls.find((call) => call.url.endsWith('/small.jar'))).toMatchObject({ chunked: false })
      expect(calls.find((call) => call.url.endsWith('/unknown.jar'))).toMatchObject({ chunked: false })
      expect(fs.readFileSync(path.join(dir, 'mods', 'big.jar')).equals(big)).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('CurseForge files resolved with a fileLength hint use the chunked downloader', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-cf-chunk-'))
    try {
      const bytes = Buffer.from('curseforge big jar')
      const calls: Array<{ chunked: boolean; hint?: number }> = []
      const downloader: FileDownloader = {
        download: async (_url, _maxBytes, options) => {
          calls.push({ chunked: false, ...(options?.sizeHint !== undefined ? { hint: options.sizeHint } : {}) })
          return bytes
        },
        downloadChunked: async (_url, _maxBytes, options) => {
          calls.push({ chunked: true, ...(options?.sizeHint !== undefined ? { hint: options.sizeHint } : {}) })
          return bytes
        },
      }
      const manifest: CurseManifest = {
        minecraft: { version: '1.20.1', modLoaders: [] },
        manifestType: 'minecraftModpack',
        name: 'CF Chunk Test',
        files: [{ projectID: 10, fileID: 20 }],
      }
      const result = await downloadCurseForgeFiles(nodeFsPort(), dir, manifest, downloader, async () => ({
        fileName: 'cf-big.jar',
        downloadUrl: 'https://edge.example.invalid/cf-big.jar',
        fileSize: 6 * 1024 * 1024,
      }))
      expect(result).toMatchObject({ downloaded: 1, skipped: 0, warnings: [] })
      expect(calls).toEqual([{ chunked: true, hint: 6 * 1024 * 1024 }])
      expect(fs.readFileSync(path.join(dir, 'mods', 'cf-big.jar')).equals(bytes)).toBe(true)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
