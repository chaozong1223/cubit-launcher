import path from 'node:path'
import type { FsPort } from '../../../core/ports'
import { openZipFile } from '../../../core/zip/reader'
import { readModMetadata } from '../metadata'
import { parseLang, type LangFormat } from './lang'

/**
 * Read language entries out of a mod jar without extracting or modifying it.
 * Every namespace under `assets/<ns>/lang/` is reported separately, with the
 * local `en_us` and any built-in `zh_cn` source. Broken jars are reported with
 * an `error` instead of aborting the whole scan.
 */

export interface ModNamespaceLang {
  ns: string
  en: Record<string, string>
  zh: Record<string, string>
  enFormat: LangFormat | null
  zhFormat: LangFormat | null
  problems: string[]
}

export interface ModBundle {
  file: string
  path: string
  enabled: boolean
  modId: string | null
  modName: string | null
  error: string | null
  namespaces: ModNamespaceLang[]
}

const LANG_ENTRY_RE = /^assets\/([^/]+)\/lang\/(en_us|zh_cn)\.(json|lang)$/
const MAX_LANG_ENTRY_BYTES = 8 * 1024 * 1024

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** List `.jar` (enabled) and `.jar.disabled` files in `<gameDir>/mods`. */
export function listModJars(
  fs: FsPort,
  gameDir: string,
): Array<{ fileName: string; path: string; enabled: boolean }> {
  const dir = path.join(gameDir, 'mods')
  if (!fs.exists(dir)) return []
  const out: Array<{ fileName: string; path: string; enabled: boolean }> = []
  let names: string[] = []
  try {
    names = fs.readDir(dir)
  } catch {
    return []
  }
  for (const fileName of names.sort()) {
    const target = path.join(dir, fileName)
    const stat = fs.stat(target)
    if (!stat || !stat.isFile()) continue
    const lower = fileName.toLowerCase()
    if (lower.endsWith('.jar.disabled')) out.push({ fileName, path: target, enabled: false })
    else if (lower.endsWith('.jar')) out.push({ fileName, path: target, enabled: true })
  }
  return out
}

export function readModBundle(
  fs: FsPort,
  jarPath: string,
  options: { fileName?: string; enabled?: boolean } = {},
): ModBundle {
  const file = options.fileName ?? path.basename(jarPath)
  const enabled = options.enabled ?? !file.toLowerCase().endsWith('.disabled')
  const base: ModBundle = {
    file,
    path: jarPath,
    enabled,
    modId: null,
    modName: null,
    error: null,
    namespaces: [],
  }
  if (!enabled) return base

  let archive
  try {
    archive = openZipFile(fs, jarPath)
  } catch (error) {
    return { ...base, error: `无法读取模组文件：${messageOf(error)}` }
  }

  try {
    const meta = readModMetadata(fs, jarPath)
    base.modId = meta.metadata?.id ?? null
    base.modName = meta.metadata?.name ?? null
  } catch {
    // Metadata is optional for localization; language entries still count.
  }

  interface RawNamespace {
    en: Partial<Record<LangFormat, { entries: Record<string, string>; problems: string[] }>>
    zh: Partial<Record<LangFormat, { entries: Record<string, string>; problems: string[] }>>
    problems: string[]
  }
  const raw = new Map<string, RawNamespace>()
  for (const entry of archive.entries) {
    if (entry.isDirectory || entry.isSymlink) continue
    const match = LANG_ENTRY_RE.exec(entry.name)
    if (!match) continue
    const [, ns, locale, ext] = match
    const format = ext as LangFormat
    let bucket = raw.get(ns)
    if (!bucket) {
      bucket = { en: {}, zh: {}, problems: [] }
      raw.set(ns, bucket)
    }
    if (entry.size > MAX_LANG_ENTRY_BYTES) {
      bucket.problems.push(`${entry.name} 超过 8MB，已跳过`)
      continue
    }
    let parsed: { entries: Record<string, string>; problems: string[] }
    try {
      parsed = parseLang(archive.readEntry(entry).toString('utf8'), format)
    } catch (error) {
      bucket.problems.push(`${entry.name} 读取失败：${messageOf(error)}`)
      continue
    }
    if (parsed.problems.length > 0) {
      bucket.problems.push(`${entry.name}: ${parsed.problems.join('；')}`)
    }
    const target = locale === 'en_us' ? bucket.en : bucket.zh
    target[format] = { entries: parsed.entries, problems: parsed.problems }
  }

  const namespaces: ModNamespaceLang[] = []
  for (const ns of [...raw.keys()].sort()) {
    const bucket = raw.get(ns) as RawNamespace
    const pick = (
      source: Partial<Record<LangFormat, { entries: Record<string, string> }>>,
    ): { entries: Record<string, string>; format: LangFormat | null } => {
      const json = source.json?.entries
      const lang = source.lang?.entries
      const hasJson = json !== undefined && Object.keys(json).length > 0
      const hasLang = lang !== undefined && Object.keys(lang).length > 0
      if (hasJson) return { entries: json, format: 'json' }
      if (hasLang) return { entries: lang, format: 'lang' }
      if (json !== undefined) return { entries: json, format: 'json' }
      if (lang !== undefined) return { entries: lang, format: 'lang' }
      return { entries: {}, format: null }
    }
    const en = pick(bucket.en)
    const zh = pick(bucket.zh)
    namespaces.push({
      ns,
      en: en.entries,
      zh: zh.entries,
      enFormat: en.format,
      zhFormat: zh.format,
      problems: bucket.problems,
    })
  }
  return { ...base, namespaces }
}
