import path from 'node:path'
import type { FsPort } from '../../core/ports'
import { JobCancelledError } from '../../core/job/kernel'
import { CurseForgeClient } from '../../core/curseforge/client'
import { loadCurseForgeConfig } from '../../core/curseforge/settings'
import { openZipFile, type ZipArchive, type ZipLimits } from '../../core/zip/reader'
import { safeEntryPath } from '../../core/zip/reader'
import type { Loader } from '@shared/instance'
import type { ModpackFormat } from '@shared/mods'
import { AppError } from '@shared/errors'
import { readJsonEntry } from './archive'
import {
  downloadVerified,
  MAX_PACK_FILE_BYTES,
  sha1 as sha1Of,
  sha512 as sha512Of,
  type FileDownloader,
  type FileHashes,
} from './downloader'

export interface MrpackFile {
  path: string
  hashes: FileHashes
  downloads: string[]
  fileSize?: number
  env?: { client?: string; server?: string }
}

export interface MrpackIndex {
  formatVersion: number
  game: string
  versionId: string
  name: string
  files: MrpackFile[]
  dependencies: Record<string, string>
}

export interface CurseManifest {
  minecraft: {
    version: string
    modLoaders: Array<{ id: string; primary?: boolean }>
  }
  manifestType: string
  name: string
  files: Array<{
    projectID: number
    fileID: number
    required?: boolean
    /** Some repacked CF zips carry these; use them before the API. */
    fileName?: string
    downloadUrl?: string
    hashes?: FileHashes
  }>
  overrides?: string
}

export interface PackManifest {
  format: ModpackFormat
  name: string
  mcVersion: string | null
  loader: Loader
  index: MrpackIndex | CurseManifest
}

const LOADER_KEYS: Record<string, Loader['type']> = {
  'fabric-loader': 'fabric',
  'quilt-loader': 'quilt',
  forge: 'forge',
  neoforge: 'neoforge',
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseLoader(dependencies: Record<string, unknown>): Loader {
  for (const [key, type] of Object.entries(LOADER_KEYS)) {
    const version = dependencies[key]
    if (typeof version === 'string' && version.length > 0) return { type, version }
  }
  return { type: 'vanilla', version: null }
}

export function parseCurseLoader(id: string | undefined): Loader {
  if (!id) return { type: 'vanilla', version: null }
  const dash = id.indexOf('-')
  if (dash < 0) return { type: 'unknown', version: id }
  const rawType = id.slice(0, dash).toLowerCase()
  const version = id.slice(dash + 1)
  if (rawType === 'forge') return { type: 'forge', version }
  if (rawType === 'neoforge') return { type: 'neoforge', version }
  if (rawType === 'fabric') return { type: 'fabric', version }
  if (rawType === 'quilt') return { type: 'quilt', version }
  return { type: 'unknown', version: id }
}

function parseCurseManifest(raw: unknown): CurseManifest {
  const record = asRecord(raw)
  const minecraft = record ? asRecord(record.minecraft) : null
  if (!record || !minecraft || typeof minecraft.version !== 'string') {
    throw new AppError('MODS.PACK_INVALID', 'CurseForge manifest.json 缺少 minecraft.version')
  }
  const files = Array.isArray(record.files) ? record.files : []
  const parsedFiles = files.flatMap((item) => {
    const entry = asRecord(item)
    if (!entry) return []
    const projectID = Number(entry.projectID)
    const fileID = Number(entry.fileID)
    if (!Number.isInteger(projectID) || !Number.isInteger(fileID)) return []
    const hashes = asRecord(entry.hashes)
    return [
      {
        projectID,
        fileID,
        required: entry.required !== false,
        ...(typeof entry.fileName === 'string' ? { fileName: entry.fileName } : {}),
        ...(typeof entry.downloadUrl === 'string' ? { downloadUrl: entry.downloadUrl } : {}),
        ...(hashes && typeof hashes.sha1 === 'string'
          ? { hashes: { sha1: hashes.sha1 } }
          : {}),
      },
    ]
  })
  return {
    minecraft: {
      version: minecraft.version,
      modLoaders: Array.isArray(minecraft.modLoaders)
        ? minecraft.modLoaders.flatMap((item) => {
            const entry = asRecord(item)
            return entry && typeof entry.id === 'string'
              ? [{ id: entry.id, primary: entry.primary === true }]
              : []
          })
        : [],
    },
    manifestType: typeof record.manifestType === 'string' ? record.manifestType : 'minecraftModpack',
    name: typeof record.name === 'string' ? record.name : 'CurseForge modpack',
    files: parsedFiles,
    overrides: typeof record.overrides === 'string' ? record.overrides : 'overrides',
  }
}

function parseMrpack(raw: unknown): MrpackIndex {
  const record = asRecord(raw)
  if (!record || Number(record.formatVersion) !== 1 || record.game !== 'minecraft') {
    throw new AppError('MODS.PACK_INVALID', '不支持的 .mrpack 格式（需要 formatVersion=1）')
  }
  const dependencies = asRecord(record.dependencies)
  if (!dependencies) {
    throw new AppError('MODS.PACK_INVALID', '.mrpack 缺少 dependencies')
  }
  const files = Array.isArray(record.files) ? record.files : []
  const parsedFiles = files.flatMap((item) => {
    const entry = asRecord(item)
    if (!entry || typeof entry.path !== 'string') return []
    const hashes = asRecord(entry.hashes) ?? {}
    const downloads = Array.isArray(entry.downloads)
      ? entry.downloads.filter((url): url is string => typeof url === 'string')
      : []
    const env = asRecord(entry.env)
    return [
      {
        path: entry.path,
        hashes: {
          ...(typeof hashes.sha1 === 'string' ? { sha1: hashes.sha1 } : {}),
          ...(typeof hashes.sha512 === 'string' ? { sha512: hashes.sha512 } : {}),
        },
        downloads,
        ...(typeof entry.fileSize === 'number' ? { fileSize: entry.fileSize } : {}),
        ...(env
          ? {
              env: {
                ...(typeof env.client === 'string' ? { client: env.client } : {}),
                ...(typeof env.server === 'string' ? { server: env.server } : {}),
              },
            }
          : {}),
      },
    ]
  })
  return {
    formatVersion: 1,
    game: 'minecraft',
    versionId: typeof record.versionId === 'string' ? record.versionId : '1.0.0',
    name: typeof record.name === 'string' ? record.name : 'Modrinth modpack',
    files: parsedFiles,
    dependencies: Object.fromEntries(
      Object.entries(dependencies).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    ),
  }
}

export function readPackManifest(fs: FsPort, archive: ZipArchive): PackManifest {
  if (archive.has('modrinth.index.json')) {
    const index = parseMrpack(readJsonEntry(archive, 'modrinth.index.json'))
    return {
      format: 'modrinth',
      name: index.name,
      mcVersion: index.dependencies.minecraft ?? null,
      loader: parseLoader(index.dependencies),
      index,
    }
  }
  if (archive.has('manifest.json')) {
    const manifest = parseCurseManifest(readJsonEntry(archive, 'manifest.json'))
    const primary = manifest.minecraft.modLoaders.find((loader) => loader.primary) ??
      manifest.minecraft.modLoaders[0]
    return {
      format: 'curseforge',
      name: manifest.name,
      mcVersion: manifest.minecraft.version,
      loader: parseCurseLoader(primary?.id),
      index: manifest,
    }
  }
  void fs
  throw new AppError('MODS.PACK_UNSUPPORTED', '不是可识别的整合包（缺少 modrinth.index.json / manifest.json）')
}

/**
 * 启动器安装包（"套娃包"）：外层 zip 里除了整合包本体，还塞了启动器自身，
 * 所以顶层没有 `modrinth.index.json` / `manifest.json`，只有 `modpack.mrpack`。
 *
 * 真实例子：`超限征伐1.1.zip` = `modpack.mrpack`（592 MB）+ `Plain Craft
 * Launcher.exe` + `PCL/Setup.ini`。只解一层，且只认"恰好一个内层包"——
 * 多个候选时不做猜测，避免把资源包合集当成整合包。
 */
export const PACK_ENTRY_EXTENSIONS = ['.mrpack', '.zip'] as const

/**
 * 整合包 zip 的体积上限：非 zip64 格式的 32 位偏移本来最多寻址 4 GiB，
 * 读取走文件随机访问（不再整包塞进单个 Buffer），因此这个上限可以被真实验证。
 */
export const PACK_ZIP_MAX_BYTES = 4 * 1024 * 1024 * 1024
/**
 * 单个条目的解压上限。真实整合包里最大的条目是资源包（实测约 830 MiB），
 * 所以 1 GiB 足够，同时仍挡住声明体积异常的膨胀炸弹。
 */
export const PACK_ZIP_MAX_ENTRY_BYTES = 1024 * 1024 * 1024

/**
 * Limits for anything that *is* a modpack (or wraps one).
 *
 * The default 512 MB per-entry cap exists to stop zip bombs, but a modpack
 * legitimately ships one huge inner archive. Raising the caps for this code
 * path keeps the entry-count / total-expansion guards intact.
 */
export const PACK_ZIP_LIMITS: Partial<ZipLimits> = {
  maxArchiveSize: PACK_ZIP_MAX_BYTES,
  maxEntrySize: PACK_ZIP_MAX_ENTRY_BYTES,
}

export function isPackArchive(archive: ZipArchive): boolean {
  return archive.has('modrinth.index.json') || archive.has('manifest.json')
}

/** The single inner pack a launcher-installer zip wraps, or null. */
export function findNestedPack(archive: ZipArchive): string | null {
  if (isPackArchive(archive)) return null
  const candidates = archive.entries.filter(
    (entry) =>
      !entry.isDirectory &&
      PACK_ENTRY_EXTENSIONS.some((extension) => entry.name.toLowerCase().endsWith(extension)),
  )
  return candidates.length === 1 ? (candidates[0]?.name ?? null) : null
}

export interface OpenedPackArchive {
  archive: ZipArchive
  manifest: PackManifest
  /** Present when the file was a launcher installer wrapping one pack. */
  nested: { entry: string; tempFile: string } | null
}

/**
 * Open a pack file, transparently unwrapping one launcher-installer layer.
 *
 * The inner archive is written to `tempDir` (the caller owns cleanup) so a
 * wrapped 600 MB pack does not stay pinned in memory for the whole import.
 */
export function openPackArchive(
  fs: FsPort,
  file: string,
  tempDir: string,
  id: string,
): OpenedPackArchive {
  const outer = openZipFile(fs, file, PACK_ZIP_LIMITS)
  try {
    return { archive: outer, manifest: readPackManifest(fs, outer), nested: null }
  } catch (error) {
    const entryName = findNestedPack(outer)
    if (!(error instanceof AppError) || error.code !== 'MODS.PACK_UNSUPPORTED' || !entryName) {
      throw error
    }
    fs.mkdirp(tempDir)
    const tempFile = path.join(tempDir, `nested-${id}.mrpack`)
    fs.writeBytes(tempFile, outer.read(entryName))
    try {
      const inner = openZipFile(fs, tempFile, PACK_ZIP_LIMITS)
      const manifest = readPackManifest(fs, inner)
      return { archive: inner, manifest, nested: { entry: entryName, tempFile } }
    } catch (innerError) {
      // The inner file is not a pack either; do not leave a 600 MB temp behind.
      try {
        fs.remove(tempFile)
      } catch {
        /* best effort */
      }
      throw innerError
    }
  }
}

const BLOCKED_ROOTS = new Set([
  'instance.json',
  'versions',
  'logs',
  'saves',
  'screenshots',
  'crash-reports',
  '.minecraft',
])

function packTarget(gameDir: string, relative: string): string {
  const normalized = relative.replaceAll('\\', '/')
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) {
    throw new AppError('MODS.PACK_UNSAFE_PATH', `整合包包含非法路径: ${relative}`)
  }
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '..' || segment === '.')) {
    throw new AppError('MODS.PACK_UNSAFE_PATH', `整合包包含路径穿越: ${relative}`)
  }
  if (BLOCKED_ROOTS.has(segments[0].toLowerCase())) {
    throw new AppError('MODS.PACK_UNSAFE_PATH', `整合包试图写入受保护目录: ${relative}`, {
      details: { path: relative },
    })
  }
  return safeEntryPath(gameDir, normalized)
}

export interface PackDownloadResult {
  downloaded: number
  skipped: number
}

/**
 * Cancellation + progress hooks for the import job. `parts` collects the
 * `<target>.part` paths currently on disk so a cancel can delete them even if
 * the target instance directory is not (yet) owned by the importer.
 */
export interface PackDownloadOptions {
  signal?: AbortSignal
  /** Pause/cancel gate between files (the job kernel supplies checkpoint()). */
  checkpoint?: () => Promise<void>
  onBytes?: (delta: number) => void
  onFileStart?: (relative: string) => void
  onFileDone?: (relative: string, outcome: 'downloaded' | 'skipped') => void
  parts?: Set<string>
  /** Parallel file fetches; defaults to 4, clamped to 1..8. */
  concurrency?: number
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new JobCancelledError()
}

async function writeIfNeeded(
  fs: FsPort,
  target: string,
  data: Buffer,
  hashes: FileHashes,
  options: PackDownloadOptions = {},
): Promise<boolean> {
  if (fs.exists(target)) {
    const existing = fs.readBytes(target)
    const sha1 = hashes.sha1?.toLowerCase()
    const sha512 = hashes.sha512?.toLowerCase()
    if (
      (!sha1 || sha1Of(existing) === sha1) &&
      (!sha512 || sha512Of(existing) === sha512)
    ) {
      return false
    }
  }
  const part = `${target}.part`
  options.parts?.add(part)
  fs.mkdirp(path.dirname(target))
  fs.writeBytes(part, data)
  try {
    throwIfCancelled(options.signal)
  } catch (error) {
    // The write is synchronous and may have finished just as the user
    // cancelled; the partial file must not survive.
    try {
      fs.remove(part)
    } catch {
      /* best effort */
    }
    options.parts?.delete(part)
    throw error
  }
  fs.rename(part, target)
  options.parts?.delete(part)
  return true
}

function existingMatches(fs: FsPort, target: string, hashes: FileHashes): boolean {
  if (!fs.exists(target)) return false
  const data = fs.readBytes(target)
  const expectedSha1 = hashes.sha1?.toLowerCase()
  const expectedSha512 = hashes.sha512?.toLowerCase()
  return (
    (!expectedSha1 || sha1Of(data) === expectedSha1) &&
    (!expectedSha512 || sha512Of(data) === expectedSha512)
  )
}

export async function downloadMrpackFiles(
  fs: FsPort,
  gameDir: string,
  index: MrpackIndex,
  downloader: FileDownloader,
  options: PackDownloadOptions = {},
): Promise<PackDownloadResult> {
  let downloaded = 0
  let skipped = 0
  const files = index.files
  // A pack CDN that takes 51 s to deliver 3 MB (measured) makes a serial loop
  // look hung; a small pool hides the per-connection latency without turning
  // the import into a DoS.
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4))
  let next = 0
  let failure: unknown = null

  const processFile = async (file: MrpackFile): Promise<void> => {
    if (file.env?.client === 'unsupported') {
      skipped += 1
      options.onFileDone?.(file.path, 'skipped')
      return
    }
    const target = packTarget(gameDir, file.path)
    // Overrides are extracted first; an exported pack can therefore reproduce
    // files without any downloadable URL.
    if (existingMatches(fs, target, file.hashes)) {
      skipped += 1
      options.onFileDone?.(file.path, 'skipped')
      return
    }
    options.onFileStart?.(file.path)
    let result: { data: Buffer; url: string }
    try {
      result = await downloadVerified(
        downloader,
        file.downloads,
        file.hashes,
        Math.min(file.fileSize ?? MAX_PACK_FILE_BYTES, MAX_PACK_FILE_BYTES),
        {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.onBytes ? { onBytes: options.onBytes } : {}),
          ...(file.fileSize !== undefined ? { sizeHint: file.fileSize } : {}),
        },
      )
    } catch (error) {
      // The aggregate message hides *which* file broke and why; surface both so
      // a failed import is diagnosable from the launcher log alone.
      const cause =
        error instanceof AppError ? (error as AppError).details : undefined
      throw new AppError(
        'MODS.PACK_DOWNLOAD_FAILED',
        `整合包文件下载失败：${file.path}`,
        {
          retryable: true,
          details: {
            path: file.path,
            downloads: file.downloads.slice(0, 3),
            ...(cause !== undefined ? { cause } : {}),
          },
        },
      )
    }
    throwIfCancelled(options.signal)
    const wrote = await writeIfNeeded(fs, target, result.data, file.hashes, options)
    if (wrote) downloaded += 1
    else skipped += 1
    options.onFileDone?.(file.path, wrote ? 'downloaded' : 'skipped')
  }

  const worker = async (): Promise<void> => {
    for (;;) {
      if (failure || options.signal?.aborted) return
      const index = next++
      if (index >= files.length) return
      if (options.checkpoint) await options.checkpoint()
      throwIfCancelled(options.signal)
      try {
        await processFile(files[index])
      } catch (error) {
        // Stop the pool on the first real failure; its error wins.
        failure ??= error
        return
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  if (failure) throw failure
  return { downloaded, skipped }
}

export interface CurseForgeFile {
  fileName: string
  downloadUrl: string
  hashes?: FileHashes
  /** Optional length from the CurseForge API (enables ranged downloads). */
  fileSize?: number
}

export type CurseForgeResolver = (
  projectID: number,
  fileID: number,
  options?: { signal?: AbortSignal },
) => Promise<CurseForgeFile>

export interface CurseForgeResolverOptions {
  /** Reads the user's CurseForge key/mirror from the shared settings file. */
  dataRoot?: string
  fetchImpl?: typeof fetch
  userAgent?: string
  allowInsecureHosts?: string[]
  log?: {
    info?(message: string, fields?: Record<string, unknown>): void
    debug?(message: string, fields?: Record<string, unknown>): void
    warn?(message: string, fields?: Record<string, unknown>): void
  }
}

/**
 * Resolves one CurseForge manifest entry into a downloadable file.
 *
 * The user's key/mirror come from the main-process settings (shared with the
 * catalog link importer). `downloadUrl === null` means the author disabled
 * third-party distribution: we never guess a forgecdn URL (docs/02 API-10).
 */
export function createCurseForgeResolver(
  defaults: CurseForgeResolverOptions = {},
): CurseForgeResolver {
  return async (projectID, fileID, options = {}) => {
    if (options.signal?.aborted) throw new JobCancelledError()
    const config = defaults.dataRoot
      ? await loadCurseForgeConfig(defaults.dataRoot, {
          ...(defaults.log
            ? {
                log: {
                  info: defaults.log.info ?? (() => undefined),
                  warn: defaults.log.warn ?? (() => undefined),
                },
              }
            : {}),
        })
      : { apiKey: process.env.MCL_CF_API_KEY ?? null, mirrorBase: null }
    if (!config.apiKey) {
      throw new AppError(
        'MODS.CF_API_KEY_MISSING',
        '导入 CurseForge 整合包需要自备 CurseForge API key（仅保存在本机主进程）',
        {
          details: {
            hint: '在设置页填入自备 CurseForge key 后重试；overrides 仍会解压，但 manifest 中的文件无法解析下载地址。',
          },
        },
      )
    }
    const client = new CurseForgeClient({
      config,
      userAgent: defaults.userAgent ?? 'mc-launcher/0.1.0 (+https://github.com/cubit-launcher)',
      ...(defaults.fetchImpl ? { fetchImpl: defaults.fetchImpl } : {}),
      ...(defaults.allowInsecureHosts ? { allowInsecureHosts: defaults.allowInsecureHosts } : {}),
      ...(defaults.log ? { log: defaults.log } : {}),
    })
    let file
    try {
      file = await client.file(projectID, fileID, options.signal)
    } catch (error) {
      if (error instanceof AppError && error.code === 'CATALOG.CF_NOT_FOUND') {
        throw new AppError('MODS.CF_FILE_NOT_FOUND', 'CurseForge 文件不存在（可能已被作者删除）', {
          details: { projectID, fileID },
        })
      }
      throw error
    }
    if (options.signal?.aborted) throw new JobCancelledError()
    if (!file.downloadUrl) {
      throw new AppError(
        'MODS.CF_DISTRIBUTION_DISABLED',
        `作者关闭了第三方分发（downloadUrl=null）: ${file.fileName}`,
        {
          details: {
            projectID,
            fileID,
            fileName: file.fileName,
            hint: '请到 CurseForge 项目页手动下载该文件后放入 mods/，或联系整合包作者。',
          },
        },
      )
    }
    return {
      fileName: file.fileName,
      downloadUrl: file.downloadUrl,
      ...(file.hashes.sha1 ? { hashes: { sha1: file.hashes.sha1 } } : {}),
      ...(file.fileLength !== null && file.fileLength > 0 ? { fileSize: file.fileLength } : {}),
    }
  }
}

export async function downloadCurseForgeFiles(
  fs: FsPort,
  gameDir: string,
  manifest: CurseManifest,
  downloader: FileDownloader,
  resolver: CurseForgeResolver,
  options: PackDownloadOptions = {},
): Promise<PackDownloadResult & { warnings: string[] }> {
  let downloaded = 0
  let skipped = 0
  const warnings: string[] = []
  for (const file of manifest.files) {
    if (options.checkpoint) await options.checkpoint()
    throwIfCancelled(options.signal)
    const label = `${file.projectID}/${file.fileID}`
    try {
      const info: CurseForgeFile =
        file.fileName && file.downloadUrl
          ? {
              fileName: file.fileName,
              downloadUrl: file.downloadUrl,
              ...(file.hashes ? { hashes: file.hashes } : {}),
            }
          : await resolver(file.projectID, file.fileID, {
              ...(options.signal ? { signal: options.signal } : {}),
            })
      throwIfCancelled(options.signal)
      const fileName = path.basename(info.fileName)
      if (!fileName || fileName === '.' || fileName === '..') {
        throw new AppError('MODS.PACK_UNSAFE_PATH', `CurseForge 返回非法文件名: ${info.fileName}`)
      }
      options.onFileStart?.(`mods/${fileName}`)
      const target = packTarget(gameDir, `mods/${fileName}`)
      const result = await downloadVerified(downloader, [info.downloadUrl], info.hashes ?? {}, undefined, {
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onBytes ? { onBytes: options.onBytes } : {}),
        ...(info.fileSize !== undefined ? { sizeHint: info.fileSize } : {}),
      })
      throwIfCancelled(options.signal)
      const wrote = await writeIfNeeded(fs, target, result.data, info.hashes ?? {}, options)
      if (wrote) downloaded += 1
      else skipped += 1
      options.onFileDone?.(`mods/${fileName}`, wrote ? 'downloaded' : 'skipped')
    } catch (error) {
      throwIfCancelled(options.signal)
      if (error instanceof JobCancelledError) throw error
      if (
        error instanceof AppError &&
        (error.code === 'MODS.CF_API_KEY_MISSING' ||
          error.code === 'MODS.CF_FILE_NOT_FOUND' ||
          error.code === 'MODS.CF_DISTRIBUTION_DISABLED')
      ) {
        warnings.push(`${error.message}；已跳过 ${label}，overrides 仍会解压`)
        skipped += 1
        options.onFileDone?.(label, 'skipped')
        continue
      }
      if (file.required === false) {
        warnings.push(`跳过可选文件 ${label}: ${error instanceof Error ? error.message : String(error)}`)
        skipped += 1
        options.onFileDone?.(label, 'skipped')
        continue
      }
      throw error
    }
  }
  return { downloaded, skipped, warnings }
}
