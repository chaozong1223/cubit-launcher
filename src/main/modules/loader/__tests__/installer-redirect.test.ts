import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { LoaderHttp } from '../core/http'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-loader-redirect-'))
  dirs.push(dir)
  return dir
}

interface StubRoute {
  status: number
  location?: string
  body?: Buffer
}

type RequestOnce = (
  url: URL,
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<{ status: number; headers: Record<string, string>; stream: NodeJS.ReadableStream }>

function stubHttp(routes: Record<string, StubRoute>): { http: LoaderHttp; requested: string[] } {
  const requested: string[] = []
  const http = new LoaderHttp({ userAgent: 'mc-launcher/test' })
  ;(http as unknown as { requestOnce: RequestOnce }).requestOnce = async (url: URL) => {
    const key = url.toString()
    requested.push(key)
    const route = routes[key]
    if (!route) throw new Error(`unexpected request ${key}`)
    const headers: Record<string, string> = route.location ? { location: route.location } : {}
    return {
      status: route.status,
      headers,
      stream: Readable.from(route.body ? [route.body] : []),
    }
  }
  return { http, requested }
}

const MIRROR_URL =
  'https://bmclapi2.bangbang93.com/maven/net/neoforged/neoforge/26.3.0.122/neoforge-26.3.0.122-installer.jar'
const CDN_URL =
  'https://bmclapi10.mcsw.io/download/abc?name=neoforge-26.3.0.122-installer.jar'
const OFFICIAL_URL =
  'https://maven.neoforged.net/releases/net/neoforged/neoforge/26.3.0.122/neoforge-26.3.0.122-installer.jar'

describe('installer download redirects', () => {
  it('follows a BMCLAPI mirror redirect to its rotating CDN host', async () => {
    const payload = Buffer.from('PK\u0003\u0004fake-installer-bytes')
    const { http, requested } = stubHttp({
      [MIRROR_URL]: { status: 302, location: CDN_URL },
      [CDN_URL]: { status: 200, body: payload },
    })
    const dest = path.join(tempDir(), 'neoforge-installer.jar')
    const result = await http.download([{ url: MIRROR_URL, source: 'mirror' }], {
      dest,
      sha1: null,
      hashPinned: false,
      retries: 0,
    })
    expect(result.source).toBe('mirror')
    expect(result.bytes).toBe(payload.length)
    expect(result.redirects).toEqual([MIRROR_URL, CDN_URL])
    expect(requested).toEqual([MIRROR_URL, CDN_URL])
    expect(fs.readFileSync(dest)).toEqual(payload)
  })

  it('keeps unpinned official downloads on the host allowlist', async () => {
    const { http, requested } = stubHttp({
      [OFFICIAL_URL]: { status: 302, location: CDN_URL },
      [CDN_URL]: { status: 200, body: Buffer.from('unused') },
    })
    const dest = path.join(tempDir(), 'official.jar')
    await expect(
      http.download([{ url: OFFICIAL_URL, source: 'official' }], {
        dest,
        sha1: null,
        hashPinned: false,
        retries: 0,
      }),
    ).rejects.toMatchObject({
      code: 'LOADER.INSTALLER_DOWNLOAD_FAILED',
      message: expect.stringContaining('untrusted redirect host'),
    })
    expect(requested).toEqual([OFFICIAL_URL])
    expect(fs.existsSync(dest)).toBe(false)
  })

  it('follows an official redirect when the installer is SHA1-pinned and verifies the hash', async () => {
    const payload = Buffer.from('PK\u0003\u0004official-installer-bytes')
    const sha1 = crypto.createHash('sha1').update(payload).digest('hex')
    const cdn = 'https://cdn.example.net/installer.jar'
    const { http } = stubHttp({
      [OFFICIAL_URL]: { status: 302, location: cdn },
      [cdn]: { status: 200, body: payload },
    })
    const dest = path.join(tempDir(), 'pinned.jar')
    const result = await http.download([{ url: OFFICIAL_URL, source: 'official' }], {
      dest,
      sha1,
      hashPinned: true,
      retries: 0,
    })
    expect(result.sha1).toBe(sha1)
    expect(fs.readFileSync(dest)).toEqual(payload)

    const badDest = path.join(tempDir(), 'pinned-bad.jar')
    await expect(
      http.download([{ url: OFFICIAL_URL, source: 'official' }], {
        dest: badDest,
        sha1: '0'.repeat(40),
        hashPinned: true,
        retries: 0,
      }),
    ).rejects.toMatchObject({ code: 'LOADER.INSTALLER_HASH_MISMATCH' })
    expect(fs.existsSync(badDest)).toBe(false)
  })

  it('rejects redirects to private or loopback hosts even for mirror downloads', async () => {
    const { http, requested } = stubHttp({
      [MIRROR_URL]: { status: 302, location: 'https://10.0.0.1/secret.jar' },
    })
    const dest = path.join(tempDir(), 'private.jar')
    await expect(
      http.download([{ url: MIRROR_URL, source: 'mirror' }], {
        dest,
        sha1: null,
        hashPinned: false,
        retries: 0,
      }),
    ).rejects.toMatchObject({
      code: 'LOADER.INSTALLER_DOWNLOAD_FAILED',
      message: expect.stringContaining('untrusted redirect host'),
    })
    expect(requested).toEqual([MIRROR_URL])
  })

  it('never allows an untrusted initial URL, regardless of source or hash pinning', async () => {
    const { http, requested } = stubHttp({})
    const dest = path.join(tempDir(), 'evil.jar')
    await expect(
      http.download([{ url: 'https://evil.example.net/installer.jar', source: 'mirror' }], {
        dest,
        sha1: '0'.repeat(40),
        hashPinned: true,
        retries: 0,
      }),
    ).rejects.toMatchObject({
      code: 'LOADER.INSTALLER_DOWNLOAD_FAILED',
      message: expect.stringContaining('untrusted installer host'),
    })
    expect(requested).toEqual([])
  })
})

const realEnabled = process.env.MCL_REAL_LOADER === '1'

;(realEnabled ? describe : describe.skip)('real loader installer download', () => {
  it(
    'downloads the NeoForge 26.3.0.122 installer through the BMCLAPI mirror',
    async () => {
      const http = new LoaderHttp({ userAgent: 'mc-launcher/0.1.0 (+https://github.com/chaozong1223/cubit-launcher)' })
      const dest = path.join(tempDir(), 'neoforge-26.3.0.122-installer.jar')
      const result = await http.download([{ url: MIRROR_URL, source: 'mirror' }], {
        dest,
        sha1: null,
        hashPinned: false,
        retries: 1,
      })
      expect(result.source).toBe('mirror')
      expect(result.bytes).toBeGreaterThan(1024)
      const head = fs.readFileSync(dest).subarray(0, 2).toString('latin1')
      expect(head).toBe('PK')
      expect(result.redirects.length).toBeGreaterThanOrEqual(2)
    },
    120_000,
  )
})
