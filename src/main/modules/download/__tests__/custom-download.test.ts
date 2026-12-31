import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ScopedLogger } from '../../../kernel/logger'
import { DownloadError } from '../core/errors'
import { DownloadService } from '../service'
import { startTestHttpServer, type TestHttpServer } from './support/http-server'

const logger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as unknown as ScopedLogger

const cleanup: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const fn of cleanup.splice(0)) await fn()
})

async function setup(server?: TestHttpServer) {
  if (server) cleanup.push(() => server.close())
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-custom-data-'))
  const mcRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-custom-mc-'))
  const saveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-custom-out-'))
  cleanup.push(() => {
    for (const dir of [dataRoot, mcRoot, saveDir]) fs.rmSync(dir, { recursive: true, force: true })
  })
  const service = new DownloadService({
    roots: { dataRoot, mcRoot },
    log: logger,
    appVersion: '0.1.0',
  })
  return { service, saveDir }
}

describe('downloadCustomFile', () => {
  it('downloads a plain http link into the chosen directory through a .part rename', async () => {
    const server = await startTestHttpServer()
    const payload = Buffer.from('custom-download-over-http-'.repeat(400))
    server.serve('/files/custom.bin', payload)
    const { service, saveDir } = await setup(server)

    const result = await service.downloadCustomFile({
      url: `${server.baseUrl}/files/custom.bin`,
      saveDir,
    })

    expect(result.fileName).toBe('custom.bin')
    expect(result.bytes).toBe(payload.length)
    expect(result.path).toBe(path.join(saveDir, 'custom.bin'))
    expect(fs.readFileSync(result.path).equals(payload)).toBe(true)
    expect(fs.readdirSync(saveDir)).toEqual(['custom.bin'])
    expect(server.countRequests('/files/custom.bin')).toBe(1)
  })

  it('trims the link and prefixes https:// when the scheme is omitted', async () => {
    const { service, saveDir } = await setup()
    const seen: string[] = []
    const payload = Buffer.from('scheme-less payload')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        seen.push(input instanceof URL ? input.toString() : String(input))
        return new Response(new Uint8Array(payload), { status: 200 })
      }),
    )

    const result = await service.downloadCustomFile({
      url: '  mirrors.example.test/files/a/b%20c.bin  ',
      saveDir,
    })

    expect(seen).toEqual(['https://mirrors.example.test/files/a/b%20c.bin'])
    expect(result.fileName).toBe('b c.bin')
    expect(fs.readFileSync(result.path).equals(payload)).toBe(true)
  })

  it('still rejects non-http(s) schemes with a clear message and writes nothing', async () => {
    const { service, saveDir } = await setup()
    const error = await service
      .downloadCustomFile({ url: 'ftp://files.example.test/a.bin', saveDir })
      .then(() => null)
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(DownloadError)
    expect((error as DownloadError).code).toBe('DOWNLOAD.INSECURE_URL')
    expect((error as DownloadError).toShape().message).toBe('只支持 http/https 链接，已拒绝')
    expect(fs.readdirSync(saveDir)).toEqual([])
  })

  it('reports a malformed link instead of blaming HTTPS', async () => {
    const { service, saveDir } = await setup()
    const error = await service
      .downloadCustomFile({ url: 'http://', saveDir })
      .then(() => null)
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(DownloadError)
    expect((error as DownloadError).toShape().message).toContain('下载地址格式无效')
    expect(fs.readdirSync(saveDir)).toEqual([])
  })
})
