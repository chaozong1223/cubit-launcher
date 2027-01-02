import crypto from 'node:crypto'
import path from 'node:path'
import type { I18nCfpaInfo } from '@shared/mods'
import type { FsPort } from '../../../core/ports'
import { openZipFile, type ZipArchive } from '../../../core/zip/reader'
import { parseLang, type LangFormat } from './lang'

/**
 * Runtime downloader/index for the CFPA community translation pack
 * (CFPAOrg/Minecraft-Mod-Language-Package, `autobuild` release).
 *
 * The pack is never shipped with the launcher: it is fetched on demand,
 * checked against the release's official `.md5` asset, cached under the data
 * root, and indexed by `assets/<namespace>/lang/zh_cn.(json|lang)`. A failed
 * download keeps the previous verified pack. CFPA translations are licensed
 * CC BY-NC-SA 4.0; attribution travels with every generated resource pack.
 */

export const CFPA_LICENSE = 'CC BY-NC-SA 4.0'
export const CFPA_LICENSE_URL = 'https://creativecommons.org/licenses/by-nc-sa/4.0/'
export const CFPA_SOURCE_URL = 'https://github.com/CFPAOrg/Minecraft-Mod-Language-Package'
export const CFPA_RELEASE_BASE =
  'https://github.com/CFPAOrg/Minecraft-Mod-Language-Package/releases/download/autobuild/'
export const CFPA_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const DOWNLOAD_TIMEOUT_MS = 90_000

interface CfpaAssetSpec {
  asset: string
  md5Asset: string
}

interface CfpaLineSpec {
  line: string
  base: CfpaAssetSpec
  fabric?: CfpaAssetSpec
}

const CFPA_ASSETS: Record<string, CfpaLineSpec> = {
  '1.10.2': {
    line: '1.10.2',
    base: { asset: 'Minecraft-Mod-Language-Modpack-1-10-2.zip', md5Asset: '1.10.2.md5' },
  },
  '1.16': {
    line: '1.16',
    base: { asset: 'Minecraft-Mod-Language-Modpack-1-16.zip', md5Asset: '1.16.md5' },
    fabric: {
      asset: 'Minecraft-Mod-Language-Modpack-1-16-Fabric.zip',
      md5Asset: '1.16-fabric.md5',
    },
  },
  '1.18': {
    line: '1.18',
    base: { asset: 'Minecraft-Mod-Language-Modpack-1-18.zip', md5Asset: '1.18.md5' },
    fabric: {
      asset: 'Minecraft-Mod-Language-Modpack-1-18-Fabric.zip',
      md5Asset: '1.18-fabric.md5',
    },
  },
  '1.19': {
    line: '1.19',
    base: { asset: 'Minecraft-Mod-Language-Modpack-1-19.zip', md5Asset: '1.19.md5' },
  },
  '1.20': {
    line: '1.20',
    base: { asset: 'Minecraft-Mod-Language-Modpack-1-20.zip', md5Asset: '1.20.md5' },
    fabric: {
      asset: 'Minecraft-Mod-Language-Modpack-1-20-Fabric.zip',
      md5Asset: '1.20-fabric.md5',
    },
  },
  '1.21': {
    line: '1.21',
    base: { asset: 'Minecraft-Mod-Language-Modpack-1-21.zip', md5Asset: '1.21.md5' },
    fabric: {
      asset: 'Minecraft-Mod-Language-Modpack-1-21-Fabric.zip',
      md5Asset: '1.21-fabric.md5',
    },
  },
  '26.1': {
    line: '26.1',
    base: { asset: 'Minecraft-Mod-Language-Modpack-26-1.zip', md5Asset: '26.1.md5' },
    fabric: {
      asset: 'Minecraft-Mod-Language-Modpack-26-1-Fabric.zip',
      md5Asset: '26.1-fabric.md5',
    },
  },
}

export interface CfpaChoice {
  /** Cache key for this asset variant, e.g. `1.20` or `1.20-fabric`. */
  key: string
  line: string
  asset: string
  md5Asset: string
  loader: 'base' | 'fabric'
}

/** Pick the CFPA release asset for this Minecraft version / loader. */
export function resolveCfpaChoice(
  mcVersion: string | null | undefined,
  loader: string | null | undefined,
): CfpaChoice | null {
  if (!mcVersion) return null
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(mcVersion.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = match[3] ? Number(match[3]) : 0
  let line: string | null = null
  if (major === 1 && minor === 10 && patch === 2) line = '1.10.2'
  else if (major === 1 && minor === 16) line = '1.16'
  else if (major === 1 && minor === 18) line = '1.18'
  else if (major === 1 && minor === 19) line = '1.19'
  else if (major === 1 && minor === 20) line = '1.20'
  else if (major === 1 && minor === 21) line = '1.21'
  else if (major === 26 && minor === 1) line = '26.1'
  if (!line) return null
  const spec = CFPA_ASSETS[line]
  const wantsFabric = loader === 'fabric' || loader === 'quilt'
  if (wantsFabric && spec.fabric) {
    return {
      key: `${line}-fabric`,
      line,
      asset: spec.fabric.asset,
      md5Asset: spec.fabric.md5Asset,
      loader: 'fabric',
    }
  }
  return { key: line, line, asset: spec.base.asset, md5Asset: spec.base.md5Asset, loader: 'base' }
}

export function md5Hex(buffer: Buffer): string {
  return crypto.createHash('md5').update(buffer).digest('hex')
}

export interface CfpaMeta extends I18nCfpaInfo {
  schemaVersion: 1
  key: string
  md5Asset: string
  lastCheckedAt: number
}

export interface CfpaPaths {
  dir: string
  zipPath: string
  metaPath: string
}

export function cfpaPaths(dataRoot: string, choice: CfpaChoice): CfpaPaths {
  const dir = path.join(dataRoot, 'modules', 'mods', 'i18n', 'cfpa')
  return {
    dir,
    zipPath: path.join(dir, choice.asset),
    metaPath: path.join(dir, `${choice.key}.json`),
  }
}

function readMeta(fs: FsPort, file: string): CfpaMeta | null {
  try {
    if (!fs.exists(file)) return null
    const parsed = JSON.parse(fs.readText(file)) as Partial<CfpaMeta>
    if (
      typeof parsed.asset !== 'string' ||
      typeof parsed.md5 !== 'string' ||
      typeof parsed.lastCheckedAt !== 'number' ||
      typeof parsed.fetchedAt !== 'number'
    ) {
      return null
    }
    return {
      schemaVersion: 1,
      key: typeof parsed.key === 'string' ? parsed.key : parsed.asset,
      md5Asset: typeof parsed.md5Asset === 'string' ? parsed.md5Asset : '',
      mcVersion: typeof parsed.mcVersion === 'string' ? parsed.mcVersion : '',
      asset: parsed.asset,
      md5: parsed.md5,
      bytes: typeof parsed.bytes === 'number' ? parsed.bytes : 0,
      fetchedAt: parsed.fetchedAt,
      lastCheckedAt: parsed.lastCheckedAt,
      license: CFPA_LICENSE,
      licenseUrl: CFPA_LICENSE_URL,
      sourceUrl: CFPA_SOURCE_URL,
    }
  } catch {
    return null
  }
}

export interface CfpaResolutionOptions {
  fs: FsPort
  dataRoot: string
  mcVersion: string
  loader: string
  now?: number
  fetchImpl?: typeof fetch
  /** false = use the cached pack only, never touch the network. */
  allowNetwork?: boolean
  checkIntervalMs?: number
  /** Optional mirror base URL (must end with `/`); tests inject a local server. */
  mirrorBaseUrl?: string
}

export interface CfpaResolution {
  /** Public metadata of the usable cached pack (null when none). */
  meta: I18nCfpaInfo | null
  /** True when the release's MD5 differs from the cached pack. */
  updateAvailable: boolean
  /** Human-readable explanation when no pack could be used/refreshed. */
  note: string | null
  index: CfpaIndex | null
  choice: CfpaChoice | null
}

async function fetchText(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, { redirect: 'follow', signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.text()
  } finally {
    clearTimeout(timer)
  }
}

async function fetchBytes(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
): Promise<Buffer> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, { redirect: 'follow', signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return Buffer.from(await response.arrayBuffer())
  } finally {
    clearTimeout(timer)
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Ensure a verified CFPA pack is cached, refreshing from the release when the
 * cached copy is stale (24h by default). Never throws for network failures:
 * the previous verified pack stays usable and the reason is returned in `note`.
 */
export async function resolveCfpa(options: CfpaResolutionOptions): Promise<CfpaResolution> {
  const fs = options.fs
  const now = options.now ?? Date.now()
  const choice = resolveCfpaChoice(options.mcVersion, options.loader)
  if (!choice) {
    return {
      meta: null,
      updateAvailable: false,
      note: `CFPA 社区汉化没有 ${options.mcVersion ?? '未知版本'}（${options.loader ?? '未知加载器'}）的已验证资源包；可改由机翻补全。`,
      index: null,
      choice: null,
    }
  }
  const paths = cfpaPaths(options.dataRoot, choice)
  const cachedMeta = readMeta(fs, paths.metaPath)
  let cachedValid = false
  let cachedMetaOk =
    cachedMeta && cachedMeta.asset === choice.asset && fs.exists(paths.zipPath) ? cachedMeta : null
  if (cachedMetaOk) {
    try {
      cachedValid = md5Hex(fs.readBytes(paths.zipPath)) === cachedMetaOk.md5
    } catch {
      cachedValid = false
    }
    if (!cachedValid) {
      cachedMetaOk = null
    }
  }

  const interval = options.checkIntervalMs ?? CFPA_CHECK_INTERVAL_MS
  const allowNetwork = options.allowNetwork !== false
  let updateAvailable = false
  let note: string | null = null
  let refreshFailed = false

  const fresh = cachedMetaOk !== null && now - cachedMetaOk.lastCheckedAt < interval
  if (!fresh && allowNetwork && options.fetchImpl) {
    const base = `${(options.mirrorBaseUrl ?? CFPA_RELEASE_BASE).replace(/\/+$/, '')}/`
    const fetchImpl = options.fetchImpl
    try {
      const md5Text = (await fetchText(fetchImpl, `${base}${choice.md5Asset}`, 20_000)).trim()
      const remoteMd5 = /^[0-9a-f]{32}$/i.exec(md5Text)?.[0]?.toLowerCase() ?? null
      if (!remoteMd5) throw new Error('MD5 文件格式无效')
      updateAvailable = Boolean(cachedMetaOk && cachedMetaOk.md5 !== remoteMd5)
      if (cachedMetaOk && cachedMetaOk.md5 === remoteMd5) {
        // Unchanged: refresh only the check timestamp so the next check waits 24h.
        const nextMeta: CfpaMeta = { ...cachedMetaOk, lastCheckedAt: now }
        fs.mkdirp(paths.dir)
        fs.writeTextAtomic(paths.metaPath, `${JSON.stringify(nextMeta, null, 2)}\n`)
      } else {
        const bytes = await fetchBytes(fetchImpl, `${base}${choice.asset}`, DOWNLOAD_TIMEOUT_MS)
        const actualMd5 = md5Hex(bytes)
        if (actualMd5 !== remoteMd5) {
          throw new Error(`MD5 校验失败（期望 ${remoteMd5}，实际 ${actualMd5}）`)
        }
        fs.mkdirp(paths.dir)
        const partPath = `${paths.zipPath}.part-${process.pid}-${Date.now()}`
        fs.writeBytes(partPath, bytes)
        try {
          fs.rename(partPath, paths.zipPath)
        } catch (error) {
          try {
            fs.remove(partPath)
          } catch {
            // ignore
          }
          throw error
        }
        const nextMeta: CfpaMeta = {
          schemaVersion: 1,
          key: choice.key,
          md5Asset: choice.md5Asset,
          mcVersion: options.mcVersion,
          asset: choice.asset,
          md5: actualMd5,
          bytes: bytes.length,
          fetchedAt: now,
          lastCheckedAt: now,
          license: CFPA_LICENSE,
          licenseUrl: CFPA_LICENSE_URL,
          sourceUrl: CFPA_SOURCE_URL,
        }
        fs.writeTextAtomic(paths.metaPath, `${JSON.stringify(nextMeta, null, 2)}\n`)
        cachedMetaOk = nextMeta
        cachedValid = true
      }
    } catch (error) {
      refreshFailed = true
      note = `CFPA 更新检查/下载失败：${messageOf(error)}${cachedMetaOk ? '（继续使用已缓存的社区包）' : ''}`
    }
  } else if (!cachedMetaOk) {
    note = allowNetwork
      ? '未配置联网下载能力，且本地没有可用的 CFPA 社区包。'
      : 'CFPA 社区包尚未缓存，当前未开启联网检查。'
  }
  if (refreshFailed && !note) note = 'CFPA 更新失败，已保留旧缓存。'

  let index: CfpaIndex | null = null
  if (cachedMetaOk && cachedValid) {
    try {
      index = CfpaIndex.open(fs, paths.zipPath)
    } catch (error) {
      note = `CFPA 社区包读取失败：${messageOf(error)}`
      index = null
    }
  }
  const publicMeta: I18nCfpaInfo | null = cachedMetaOk
    ? {
        mcVersion: cachedMetaOk.mcVersion,
        asset: cachedMetaOk.asset,
        md5: cachedMetaOk.md5,
        bytes: cachedMetaOk.bytes,
        fetchedAt: cachedMetaOk.fetchedAt,
        license: CFPA_LICENSE,
        licenseUrl: CFPA_LICENSE_URL,
        sourceUrl: CFPA_SOURCE_URL,
      }
    : null
  return { meta: publicMeta, updateAvailable, note, index, choice }
}

const CFPA_ZH_RE = /^assets\/([^/]+)\/lang\/zh_cn\.(json|lang)$/

/** Lazy namespace index over one verified CFPA archive. */
export class CfpaIndex {
  private readonly cache = new Map<string, Record<string, string> | null>()
  private readonly entries = new Map<string, { name: string; format: LangFormat }>()

  private constructor(private readonly archive: ZipArchive) {
    for (const entry of archive.entries) {
      if (entry.isDirectory || entry.isSymlink) continue
      const match = CFPA_ZH_RE.exec(entry.name)
      if (!match) continue
      const [, ns, ext] = match
      const existing = this.entries.get(ns)
      // Prefer the JSON variant when a namespace ships both.
      if (!existing || (existing.format === 'lang' && ext === 'json')) {
        this.entries.set(ns, { name: entry.name, format: ext as LangFormat })
      }
    }
  }

  static open(fs: FsPort, zipPath: string): CfpaIndex {
    return new CfpaIndex(openZipFile(fs, zipPath))
  }

  static fromArchive(archive: ZipArchive): CfpaIndex {
    return new CfpaIndex(archive)
  }

  get namespaces(): string[] {
    return [...this.entries.keys()].sort()
  }

  getNamespace(ns: string): Record<string, string> | null {
    if (this.cache.has(ns)) return this.cache.get(ns) ?? null
    const info = this.entries.get(ns)
    if (!info) {
      this.cache.set(ns, null)
      return null
    }
    try {
      const parsed = parseLang(this.archive.read(info.name).toString('utf8'), info.format)
      const entries = Object.keys(parsed.entries).length > 0 ? parsed.entries : null
      this.cache.set(ns, entries)
      return entries
    } catch {
      this.cache.set(ns, null)
      return null
    }
  }
}
