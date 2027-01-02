/**
 * Minecraft language file parsing/serialization.
 *
 * Modern (1.13+) language files are flat JSON objects `{ "key": "value" }`;
 * legacy (<=1.12.2) files are `.lang` text with `key=value` lines. Only string
 * values are accepted; broken lines / non-string entries are skipped and
 * reported as problems instead of failing the whole file.
 */

export type LangFormat = 'json' | 'lang'

export interface ParsedLang {
  entries: Record<string, string>
  problems: string[]
}

export function langFormatFromName(name: string): LangFormat | null {
  const lower = name.toLowerCase()
  if (lower.endsWith('.json')) return 'json'
  if (lower.endsWith('.lang')) return 'lang'
  return null
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

export function parseLangJson(text: string): ParsedLang {
  const entries: Record<string, string> = {}
  const problems: string[] = []
  const source = stripBom(text).trim()
  if (source.length === 0) return { entries, problems }
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch {
    return { entries, problems: ['JSON 解析失败'] }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { entries, problems: ['语言文件根节点不是对象'] }
  }
  for (const [rawKey, value] of Object.entries(parsed as Record<string, unknown>)) {
    const key = rawKey.trim()
    if (!key) {
      problems.push('键为空')
      continue
    }
    if (typeof value !== 'string') {
      problems.push(`${key}: 值不是字符串`)
      continue
    }
    entries[key] = value
  }
  return { entries, problems }
}

export function parseLangDot(text: string): ParsedLang {
  const entries: Record<string, string> = {}
  const problems: string[] = []
  const lines = stripBom(text).split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) {
      problems.push(`第 ${index + 1} 行缺少 key=value`)
      continue
    }
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    if (!key) {
      problems.push(`第 ${index + 1} 行键为空`)
      continue
    }
    if (!value) {
      problems.push(`${key}: 值为空`)
      continue
    }
    entries[key] = value
  }
  return { entries, problems }
}

export function parseLang(text: string, format: LangFormat): ParsedLang {
  return format === 'json' ? parseLangJson(text) : parseLangDot(text)
}

function sorted(entries: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of Object.keys(entries).sort()) out[key] = entries[key]
  return out
}

export function serializeLangJson(entries: Record<string, string>): string {
  return `${JSON.stringify(sorted(entries), null, 2)}\n`
}

export function serializeLangDot(entries: Record<string, string>): string {
  const lines = Object.keys(entries)
    .sort()
    .map((key) => `${key}=${entries[key]}`)
  return `${lines.join('\n')}\n`
}

export function serializeLang(entries: Record<string, string>, format: LangFormat): string {
  return format === 'json' ? serializeLangJson(entries) : serializeLangDot(entries)
}
