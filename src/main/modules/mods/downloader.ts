import crypto from 'node:crypto'
import https from 'node:https'
import { JobCancelledError } from '../../core/job/kernel'
import { AppError } from '@shared/errors'

/**
 * Single downloadable pack file cap. Real packs ship big resource/music packs:
 * `方可梦-未完成的旅途-2.2-魔改` alone has files of ~326 MiB and ~281 MiB, so
 * the old 256 MiB cap rejected valid files mid-import. Matches the 512 MiB cap
 * used when installing a single local mod/resource pack file.
 */
export const MAX_PACK_FILE_BYTES = 512 * 1024 * 1024

export interface FileDownloadOptions {
  /** Aborts the HTTP body read (modpack import job cancellation). */
  signal?: AbortSignal
  /** Called with each received chunk so the job can report byte progress. */
  onBytes?: (delta: number) => void
  /**
   * Caller-known file size (mrpack `fileSize` / CurseForge `fileLength`). It is
   * only used to decide whether a ranged parallel download is worthwhile; the
   * real length is always re-read from the server response.
   */
  sizeHint?: number
}

export interface FileDownloader {
  download(url: string, maxBytes?: number, options?: FileDownloadOptions): Promise<Buffer>
  /**
   * Optional large-file path: fetches one file as several parallel HTTPS Range
   * requests. Must fall back to a single connection when the server ignores
   * ranges or the actual file turns out to be small.
   */
  downloadChunked?(url: string, maxBytes?: number, options?: FileDownloadOptions): Promise<Buffer>
}

export interface FileHashes {
  sha1?: string
  sha512?: string
}

function abortError(): JobCancelledError {
  return new JobCancelledError('下载已取消')
}

/**
 * HTTPS downloader with explicit timeouts.
 *
 * `fetch` was the wrong tool here: undici's connect timeout is ~10 s, and
 * cdn.modrinth.com measured 51 s for a 3 MB jar on this network (and often
 * refuses the connection outright). Every modpack import therefore died with
 * "fetch failed / UND_ERR_CONNECT_TIMEOUT" on the first file. `https.get` with
 * a 30 s socket timeout and a 5 min overall budget actually completes.
 */
const DOWNLOAD_CONNECT_TIMEOUT_MS = 30_000
const DOWNLOAD_TOTAL_TIMEOUT_MS = 5 * 60_000

/** Pack files at least this big are fetched as parallel byte ranges. */
export const PACK_CHUNK_THRESHOLD_BYTES = 4 * 1024 * 1024
/** Smallest range worth a separate connection (handshake cost). */
const PACK_MIN_CHUNK_BYTES = 2 * 1024 * 1024
const PACK_MAX_CHUNKS = 6

export interface PackChunkRange {
  start: number
  end: number
}

/**
 * Same chunk policy as the version installer: only large files are split,
 * every piece is at least 2 MiB, and one file never uses more than 6 sockets.
 */
export function planPackChunkRanges(size: number): PackChunkRange[] {
  if (size <= 0) return []
  if (size < PACK_CHUNK_THRESHOLD_BYTES) return [{ start: 0, end: size - 1 }]
  const count = Math.max(1, Math.min(PACK_MAX_CHUNKS, Math.floor(size / PACK_MIN_CHUNK_BYTES)))
  const base = Math.floor(size / count)
  const ranges: PackChunkRange[] = []
  let start = 0
  for (let index = 0; index < count; index += 1) {
    const end = index === count - 1 ? size - 1 : start + base - 1
    ranges.push({ start, end })
    start = end + 1
  }
  return ranges
}

function parseContentRange(
  value: string | string[] | undefined,
): { start: number; end: number; total: number | null } | null {
  const raw = Array.isArray(value) ? value[0] : value
  if (!raw) return null
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(raw.trim())
  if (!match) return null
  return {
    start: Number(match[1]),
    end: Number(match[2]),
    total: match[3] === '*' ? null : Number(match[3]),
  }
}

/** Internal signal: the server answered a Range request with the full body. */
class RangeUnsupportedError extends Error {}

/**
 * Caps simultaneous Range/probe requests so chunking several large files at
 * once (4 file workers × up to 6 chunks) cannot flood the CDN. 8 matches the
 * per-host limit of the regular download module.
 */
const MAX_ACTIVE_RANGE_REQUESTS = 8

class RequestLimiter {
  private active = 0
  private readonly queue: Array<{ resolve: () => void; cleanup: () => void }> = []

  constructor(private readonly limit: number) {}

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError())
    if (this.active < this.limit) {
      this.active += 1
      return Promise.resolve(this.makeRelease())
    }
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const index = this.queue.indexOf(waiter)
        if (index >= 0) this.queue.splice(index, 1)
        waiter.cleanup()
        reject(abortError())
      }
      const waiter = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort)
          resolve(this.makeRelease())
        },
        cleanup: () => {
          signal?.removeEventListener('abort', onAbort)
        },
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.queue.push(waiter)
    })
  }

  private makeRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active -= 1
      while (this.active < this.limit && this.queue.length > 0) {
        const next = this.queue.shift()
        if (!next) break
        next.cleanup()
        this.active += 1
        next.resolve()
      }
    }
  }
}

const rangeRequestLimiter = new RequestLimiter(MAX_ACTIVE_RANGE_REQUESTS)

/**
 * Asks for the first byte with a Range request and reads the real file size
 * from Content-Range. Returns null when the server ignores ranges (a 200 reply,
 * or an unusable 206) so the caller can fall back to one normal GET.
 */
async function httpsProbeTotal(
  url: string,
  options: FileDownloadOptions,
  redirects = 0,
): Promise<number | null> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new AppError('MODS.PACK_DOWNLOAD_FAILED', `下载地址无效: ${url}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new AppError('MODS.PACK_DOWNLOAD_FAILED', `拒绝非 HTTPS 下载地址: ${url}`, {
      details: { url },
    })
  }
  if (options.signal?.aborted) throw abortError()
  const release = await rangeRequestLimiter.acquire(options.signal)
  if (options.signal?.aborted) {
    release()
    throw abortError()
  }
  return new Promise((resolve, reject) => {
    let request: ReturnType<typeof https.get> | null = null
    let settled = false
    const probeTimer = setTimeout(() => {
      request?.destroy(
        new AppError('MODS.PACK_DOWNLOAD_FAILED', `探测分片大小超时: ${url}`, {
          details: { url },
        }),
      )
    }, DOWNLOAD_CONNECT_TIMEOUT_MS)
    probeTimer.unref?.()
    const onAbort = (): void => {
      request?.destroy(abortError())
    }
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(probeTimer)
      options.signal?.removeEventListener('abort', onAbort)
      release()
      fn()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      request = https.get(parsed, {
        timeout: DOWNLOAD_CONNECT_TIMEOUT_MS,
        headers: { 'User-Agent': 'mc-launcher', Range: 'bytes=0-0' },
      })
    } catch (error) {
      finish(() => reject(error))
      return
    }
    request.on('timeout', () => {
      request?.destroy(
        new AppError('MODS.PACK_DOWNLOAD_FAILED', `连接超时: ${url}`, {
          details: { url },
        }),
      )
    })
    request.on('response', (response) => {
      response.on('error', (error) => finish(() => reject(error)))
      const status = response.statusCode ?? 0
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume()
        if (redirects >= 5) {
          finish(() =>
            reject(
              new AppError('MODS.PACK_DOWNLOAD_FAILED', `重定向过多: ${url}`, {
                details: { url },
              }),
            ),
          )
          return
        }
        const next = new URL(response.headers.location, parsed).toString()
        finish(() => resolve(httpsProbeTotal(next, options, redirects + 1)))
        return
      }
      if (status !== 206) {
        // 200 = server ignored Range; anything else is handled by the normal
        // single-connection path (with its usual error reporting/retries).
        response.destroy()
        finish(() => resolve(null))
        return
      }
      const range = parseContentRange(response.headers['content-range'])
      response.destroy()
      finish(() =>
        resolve(range && range.start === 0 && range.total !== null && range.total > 0 ? range.total : null),
      )
    })
    request.on('error', (error) => finish(() => reject(error)))
  })
}

/** Downloads one exact byte range, rejecting servers that stop honouring it. */
async function httpsRangeChunk(
  url: string,
  start: number,
  end: number,
  options: FileDownloadOptions,
  redirects = 0,
): Promise<Buffer> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new AppError('MODS.PACK_DOWNLOAD_FAILED', `下载地址无效: ${url}`)
  }
  if (parsed.protocol !== 'https:') {
    throw new AppError('MODS.PACK_DOWNLOAD_FAILED', `拒绝非 HTTPS 下载地址: ${url}`, {
      details: { url },
    })
  }
  if (options.signal?.aborted) throw abortError()
  const release = await rangeRequestLimiter.acquire(options.signal)
  if (options.signal?.aborted) {
    release()
    throw abortError()
  }
  return new Promise((resolve, reject) => {
    let request: ReturnType<typeof https.get> | null = null
    let settled = false
    const totalTimer = setTimeout(() => {
      request?.destroy(
        new AppError('MODS.PACK_DOWNLOAD_FAILED', `下载超时（5 分钟）: ${url}`, {
          details: { url },
        }),
      )
    }, DOWNLOAD_TOTAL_TIMEOUT_MS)
    totalTimer.unref?.()
    const onAbort = (): void => {
      request?.destroy(abortError())
    }
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(totalTimer)
      options.signal?.removeEventListener('abort', onAbort)
      release()
      fn()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      request = https.get(parsed, {
        timeout: DOWNLOAD_CONNECT_TIMEOUT_MS,
        headers: { 'User-Agent': 'mc-launcher', Range: `bytes=${start}-${end}` },
      })
    } catch (error) {
      finish(() => reject(error))
      return
    }
    request.on('timeout', () => {
      request?.destroy(
        new AppError('MODS.PACK_DOWNLOAD_FAILED', `连接超时: ${url}`, {
          details: { url },
        }),
      )
    })
    request.on('response', (response) => {
      response.on('error', (error) => finish(() => reject(error)))
      const status = response.statusCode ?? 0
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume()
        if (redirects >= 5) {
          finish(() =>
            reject(
              new AppError('MODS.PACK_DOWNLOAD_FAILED', `重定向过多: ${url}`, {
                details: { url },
              }),
            ),
          )
          return
        }
        const next = new URL(response.headers.location, parsed).toString()
        finish(() => resolve(httpsRangeChunk(next, start, end, options, redirects + 1)))
        return
      }
      if (status === 200) {
        // The server stopped honouring Range: abort the whole chunked attempt
        // and let the caller fall back to one normal GET.
        response.destroy()
        finish(() => reject(new RangeUnsupportedError(url)))
        return
      }
      if (status !== 206) {
        response.resume()
        finish(() =>
          reject(
            new AppError('MODS.PACK_DOWNLOAD_FAILED', `分片下载失败 HTTP ${status}`, {
              retryable: status >= 500,
              details: { url, status, range: `${start}-${end}` },
            }),
          ),
        )
        return
      }
      const range = parseContentRange(response.headers['content-range'])
      if (!range || range.start !== start || range.end !== end) {
        response.destroy()
        finish(() => reject(new RangeUnsupportedError(url)))
        return
      }
      const expected = end - start + 1
      const chunks: Buffer[] = []
      let total = 0
      let done = false
      response.on('data', (chunk: Buffer) => {
        if (done) return
        total += chunk.length
        if (total > expected) {
          done = true
          request?.destroy()
          finish(() =>
            reject(
              new AppError('MODS.PACK_DOWNLOAD_FAILED', `分片大小超出预期: ${url}`, {
                details: { url, expected, actual: total },
              }),
            ),
          )
          return
        }
        chunks.push(chunk)
        options.onBytes?.(chunk.length)
      })
      response.on('end', () => {
        if (done) return
        done = true
        if (total !== expected) {
          finish(() =>
            reject(
              new AppError('MODS.PACK_DOWNLOAD_FAILED', `分片大小不一致: ${url}`, {
                details: { url, expected, actual: total },
              }),
            ),
          )
          return
        }
        finish(() => resolve(Buffer.concat(chunks, total)))
      })
    })
    request.on('error', (error) => finish(() => reject(error)))
  })
}

async function httpsDownloadChunked(
  url: string,
  maxBytes: number,
  options: FileDownloadOptions,
): Promise<Buffer> {
  const total = await httpsProbeTotal(url, options)
  if (total === null) return httpsDownload(url, maxBytes, options)
  if (total > maxBytes) {
    throw new AppError('MODS.PACK_TOO_LARGE', `文件超过大小上限: ${url}`, {
      details: { url, bytes: total, maxBytes },
    })
  }
  const ranges = planPackChunkRanges(total)
  if (ranges.length <= 1) return httpsDownload(url, maxBytes, options)

  const local = new AbortController()
  const onAbort = (): void => local.abort()
  if (options.signal?.aborted) throw abortError()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  const chunkOptions: FileDownloadOptions = { ...options, signal: local.signal }
  try {
    const pieces = await Promise.all(
      ranges.map((range) => httpsRangeChunk(url, range.start, range.end, chunkOptions)),
    )
    const data = Buffer.concat(pieces)
    if (data.length !== total) {
      throw new AppError('MODS.PACK_DOWNLOAD_FAILED', `分片合并大小不一致: ${url}`, {
        details: { url, expected: total, actual: data.length },
      })
    }
    return data
  } catch (error) {
    // Stop the sibling requests as soon as one chunk fails or the server stops
    // honouring Range.
    local.abort()
    if (options.signal?.aborted) throw abortError()
    if (!(error instanceof RangeUnsupportedError)) throw error
  } finally {
    options.signal?.removeEventListener('abort', onAbort)
  }
  return httpsDownload(url, maxBytes, options)
}

function httpsDownload(
  url: string,
  maxBytes: number,
  options: FileDownloadOptions,
  redirects = 0,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      reject(new AppError('MODS.PACK_DOWNLOAD_FAILED', `下载地址无效: ${url}`))
      return
    }
    if (parsed.protocol !== 'https:') {
      reject(
        new AppError('MODS.PACK_DOWNLOAD_FAILED', `拒绝非 HTTPS 下载地址: ${url}`, {
          details: { url },
        }),
      )
      return
    }
    if (options.signal?.aborted) {
      reject(abortError())
      return
    }

    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(totalTimer)
      options.signal?.removeEventListener('abort', onAbort)
      fn()
    }

    const request = https.get(parsed, {
      timeout: DOWNLOAD_CONNECT_TIMEOUT_MS,
      headers: { 'User-Agent': 'mc-launcher' },
    })
    const totalTimer = setTimeout(() => {
      request.destroy(
        new AppError('MODS.PACK_DOWNLOAD_FAILED', `下载超时（5 分钟）: ${url}`, {
          details: { url },
        }),
      )
    }, DOWNLOAD_TOTAL_TIMEOUT_MS)
    totalTimer.unref?.()

    function onAbort(): void {
      request.destroy(abortError())
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    request.on('timeout', () => {
      request.destroy(
        new AppError('MODS.PACK_DOWNLOAD_FAILED', `连接超时: ${url}`, {
          details: { url },
        }),
      )
    })

    request.on('response', (response) => {
      const status = response.statusCode ?? 0
      if (status >= 300 && status < 400 && response.headers.location) {
        response.resume()
        if (redirects >= 5) {
          finish(() =>
            reject(
              new AppError('MODS.PACK_DOWNLOAD_FAILED', `重定向过多: ${url}`, {
                details: { url },
              }),
            ),
          )
          return
        }
        const next = new URL(response.headers.location, parsed).toString()
        finish(() => resolve(httpsDownload(next, maxBytes, options, redirects + 1)))
        return
      }
      if (status < 200 || status >= 300) {
        response.resume()
        finish(() =>
          reject(
            new AppError('MODS.PACK_DOWNLOAD_FAILED', `下载失败 HTTP ${status}`, {
              retryable: status >= 500,
              details: { url, status },
            }),
          ),
        )
        return
      }
      const length = Number(response.headers['content-length'] ?? '0')
      if (Number.isFinite(length) && length > maxBytes) {
        response.destroy()
        finish(() =>
          reject(
            new AppError('MODS.PACK_TOO_LARGE', `文件超过大小上限: ${url}`, {
              details: { url, bytes: length, maxBytes },
            }),
          ),
        )
        return
      }

      const chunks: Buffer[] = []
      let total = 0
      let tooLarge = false
      response.on('data', (chunk: Buffer) => {
        if (tooLarge) return
        total += chunk.length
        if (total > maxBytes) {
          tooLarge = true
          request.destroy()
          finish(() =>
            reject(
              new AppError('MODS.PACK_TOO_LARGE', `文件超过大小上限: ${url}`, {
                details: { url, bytes: total, maxBytes },
              }),
            ),
          )
          return
        }
        chunks.push(chunk)
        options.onBytes?.(chunk.length)
      })
      response.on('end', () => finish(() => resolve(Buffer.concat(chunks, total))))
      response.on('error', (error) => finish(() => reject(error)))
    })

    request.on('error', (error) => finish(() => reject(error)))
  })
}

export function createHttpsDownloader(): FileDownloader {
  return {
    download(url, maxBytes = MAX_PACK_FILE_BYTES, options: FileDownloadOptions = {}) {
      return httpsDownload(url, maxBytes, options)
    },
    downloadChunked(url, maxBytes = MAX_PACK_FILE_BYTES, options: FileDownloadOptions = {}) {
      return httpsDownloadChunked(url, maxBytes, options)
    },
  }
}

export function createFetchDownloader(fetchImpl: typeof fetch = fetch): FileDownloader {
  return {
    async download(url, maxBytes = MAX_PACK_FILE_BYTES, options: FileDownloadOptions = {}) {
      if (options.signal?.aborted) throw abortError()
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new AppError('MODS.PACK_DOWNLOAD_FAILED', `下载地址无效: ${url}`)
      }
      // Pack files are public artifacts; never download them over plain HTTP.
      if (parsed.protocol !== 'https:') {
        throw new AppError('MODS.PACK_DOWNLOAD_FAILED', `拒绝非 HTTPS 下载地址: ${url}`, {
          details: { url },
        })
      }
      const response = await fetchImpl(parsed, {
        redirect: 'follow',
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (!response.ok) {
        throw new AppError('MODS.PACK_DOWNLOAD_FAILED', `下载失败 HTTP ${response.status}`, {
          retryable: response.status >= 500,
          details: { url, status: response.status },
        })
      }
      const length = Number(response.headers.get('content-length') ?? '0')
      if (Number.isFinite(length) && length > maxBytes) {
        throw new AppError('MODS.PACK_TOO_LARGE', `文件超过大小上限: ${url}`, {
          details: { url, bytes: length, maxBytes },
        })
      }

      const body = response.body
      if (!body) {
        const data = Buffer.from(await response.arrayBuffer())
        if (data.length > maxBytes) {
          throw new AppError('MODS.PACK_TOO_LARGE', `文件超过大小上限: ${url}`, {
            details: { url, bytes: data.length, maxBytes },
          })
        }
        options.onBytes?.(data.length)
        return data
      }

      const reader = body.getReader()
      const chunks: Buffer[] = []
      let total = 0
      try {
        for (;;) {
          if (options.signal?.aborted) throw abortError()
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          total += value.byteLength
          if (total > maxBytes) {
            throw new AppError('MODS.PACK_TOO_LARGE', `文件超过大小上限: ${url}`, {
              details: { url, bytes: total, maxBytes },
            })
          }
          chunks.push(Buffer.from(value))
          options.onBytes?.(value.byteLength)
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined)
        if (options.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          throw abortError()
        }
        throw error
      }
      const data = Buffer.concat(chunks, total)
      if (data.length > maxBytes) {
        throw new AppError('MODS.PACK_TOO_LARGE', `文件超过大小上限: ${url}`, {
          details: { url, bytes: data.length, maxBytes },
        })
      }
      return data
    },
  }
}

export function sha1(data: Buffer): string {
  return crypto.createHash('sha1').update(data).digest('hex').toLowerCase()
}

export function sha512(data: Buffer): string {
  return crypto.createHash('sha512').update(data).digest('hex').toLowerCase()
}

function hashMatches(data: Buffer, hashes: FileHashes): boolean {
  if (hashes.sha512 && sha512(data) !== hashes.sha512.toLowerCase()) return false
  if (hashes.sha1 && sha1(data) !== hashes.sha1.toLowerCase()) return false
  return true
}

/**
 * Try every mirror until one payload matches the declared hash. A hash mismatch
 * is a hard failure (not a reason to silently write an unverified jar).
 *
 * Each URL is attempted up to three times with a short backoff: the pack CDN
 * fails intermittently on this network (a file that downloads fine one minute
 * reports an empty error the next), and one flaky connection must not abort a
 * 4000-file import.
 *
 * Cancellation short-circuits the retry list: once the import job is aborted
 * there is no point trying another URL.
 */
export async function downloadVerified(
  downloader: FileDownloader,
  urls: string[],
  hashes: FileHashes,
  maxBytes = MAX_PACK_FILE_BYTES,
  options: FileDownloadOptions = {},
): Promise<{ data: Buffer; url: string }> {
  const usable = urls.filter((url) => typeof url === 'string' && url.length > 0)
  if (usable.length === 0) {
    throw new AppError('MODS.PACK_DOWNLOAD_FAILED', '整合包文件没有可用的下载地址')
  }
  const errors: string[] = []
  const attemptsPerUrl = 3
  for (const url of usable) {
    for (let attempt = 1; attempt <= attemptsPerUrl; attempt += 1) {
      if (options.signal?.aborted) throw abortError()
      try {
        const useChunked =
          typeof downloader.downloadChunked === 'function' &&
          typeof options.sizeHint === 'number' &&
          options.sizeHint >= PACK_CHUNK_THRESHOLD_BYTES
        const data = useChunked
          ? await downloader.downloadChunked!(url, maxBytes, options)
          : await downloader.download(url, maxBytes, options)
        if (!hashMatches(data, hashes)) {
          errors.push(`${url}: 哈希不匹配`)
          break
        }
        return { data, url }
      } catch (error) {
        if (options.signal?.aborted || error instanceof JobCancelledError) {
          throw abortError()
        }
        const code = (error as { code?: unknown } | null)?.code
        const name = error instanceof Error ? error.name : typeof error
        const message = error instanceof Error ? error.message : String(error)
        const suffix = `${code ? ` (${String(code)})` : ''} [${name}]`
        errors.push(`${url}: ${message}${suffix}${attempt < attemptsPerUrl ? ` · 第 ${attempt} 次重试` : ''}`)
        if (attempt < attemptsPerUrl) {
          await new Promise((resolve) => setTimeout(resolve, 800 * attempt))
        }
      }
    }
  }
  throw new AppError('MODS.PACK_DOWNLOAD_FAILED', '所有下载地址均失败或哈希不匹配', {
    retryable: true,
    details: { errors },
  })
}
