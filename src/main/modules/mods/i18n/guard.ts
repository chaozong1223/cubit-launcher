/**
 * Translation guard rails: placeholders, format specifiers, color codes,
 * escapes, URLs, tags and glossary terms are replaced with unique sentinels
 * before the text is sent to a provider. The returned translation must contain
 * every sentinel exactly once (placeholders in their original order) and must
 * not introduce new formatting tokens; otherwise the entry is rejected and the
 * caller falls back to the English source.
 */

/** Private-use sentinels; stripped from inputs so they can never collide. */
const SENTINEL_START = '\uE000'
const SENTINEL_END = '\uE001'
const SENTINEL_RE = /\uE000(\d+)\uE001/g

const PLACEHOLDER_RE =
  /https?:\/\/[^\s<>"']+|<\/?[a-zA-Z][^>]*>|%(?:\d+\$)?[-+#0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?[a-zA-Z%]|\{[A-Za-z0-9_:.]+\}|§[0-9a-fk-orx]|\\[nrt\\]/g

export interface ProtectedToken {
  kind: 'placeholder' | 'glossary'
  /** The original source fragment (for placeholders) or English term. */
  original: string
  /** What the sentinel is restored to (placeholder itself / Chinese term). */
  restore: string
}

export interface ProtectedText {
  text: string
  tokens: ProtectedToken[]
}

export interface GuardResult {
  ok: boolean
  /** Restored translation when ok, otherwise the reason is set. */
  text: string
  reason?: string
}

export function extractPlaceholders(text: string): string[] {
  const clean = text.replace(/[\uE000\uE001]/g, '')
  const out: string[] = []
  const re = new RegExp(PLACEHOLDER_RE.source, 'g')
  let match: RegExpExecArray | null
  while ((match = re.exec(clean)) !== null) out.push(match[0])
  return out
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function sentinel(index: number): string {
  return `${SENTINEL_START}${index}${SENTINEL_END}`
}

function protectPlaceholders(clean: string, tokens: ProtectedToken[]): string {
  const re = new RegExp(PLACEHOLDER_RE.source, 'g')
  let out = ''
  let last = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(clean)) !== null) {
    out += clean.slice(last, match.index)
    const index = tokens.length
    tokens.push({ kind: 'placeholder', original: match[0], restore: match[0] })
    out += sentinel(index)
    last = match.index + match[0].length
  }
  out += clean.slice(last)
  return out
}

const glossaryRegexCache = new Map<string, { re: RegExp; lookup: Map<string, string> }>()

function glossaryMatcher(glossary: Record<string, string>): { re: RegExp; lookup: Map<string, string> } | null {
  const terms = Object.keys(glossary).filter((term) => term.trim().length > 0)
  if (terms.length === 0) return null
  const cacheKey = terms
    .sort()
    .map((term) => `${term}\u0000${glossary[term]}`)
    .join('\u0001')
  const cached = glossaryRegexCache.get(cacheKey)
  if (cached) return cached
  const sorted = [...terms].sort((a, b) => b.length - a.length)
  const pattern = sorted.map((term) => escapeRegExp(term)).join('|')
  const re = new RegExp(`(?<![A-Za-z0-9])(?:${pattern})(?![A-Za-z0-9])`, 'g')
  const lookup = new Map(sorted.map((term) => [term, glossary[term]]))
  const matcher = { re, lookup }
  if (glossaryRegexCache.size > 32) glossaryRegexCache.clear()
  glossaryRegexCache.set(cacheKey, matcher)
  return matcher
}

/** Replace placeholders first, then glossary terms, with sequenced sentinels. */
export function protectText(source: string, glossary?: Record<string, string>): ProtectedText {
  const clean = source.replace(/[\uE000\uE001]/g, '')
  const tokens: ProtectedToken[] = []
  let text = protectPlaceholders(clean, tokens)
  if (glossary && Object.keys(glossary).length > 0) {
    const matcher = glossaryMatcher(glossary)
    if (matcher) {
      text = text.replace(matcher.re, (match) => {
        const zh = matcher.lookup.get(match)
        if (zh === undefined) return match
        const index = tokens.length
        tokens.push({ kind: 'glossary', original: match, restore: zh })
        return sentinel(index)
      })
    }
  }
  return { text, tokens }
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0
  let index = 0
  while ((index = haystack.indexOf(needle, index)) >= 0) {
    count += 1
    index += needle.length
  }
  return count
}

/**
 * Validate a provider translation against the source and restore protected
 * fragments. Fails on missing/duplicated/reordered placeholders, unknown
 * sentinels, or any newly introduced placeholder/format token.
 */
export function restoreAndValidate(
  source: string,
  translated: string,
  glossary?: Record<string, string>,
): GuardResult {
  if (typeof translated !== 'string' || translated.trim().length === 0) {
    return { ok: false, text: '', reason: '译文为空' }
  }
  const protectedSource = protectText(source, glossary)
  const tokens = protectedSource.tokens
  if (tokens.length === 0) {
    if (translated.includes(SENTINEL_START) || translated.includes(SENTINEL_END)) {
      return { ok: false, text: '', reason: '译文包含非法哨兵' }
    }
    const sourcePlaceholders = extractPlaceholders(source)
    const targetPlaceholders = extractPlaceholders(translated)
    if (JSON.stringify(sourcePlaceholders) !== JSON.stringify(targetPlaceholders)) {
      return { ok: false, text: '', reason: '译文占位符/格式符与原文不一致' }
    }
    return { ok: true, text: translated }
  }

  const starts = countOccurrences(translated, SENTINEL_START)
  const ends = countOccurrences(translated, SENTINEL_END)
  if (starts !== tokens.length || ends !== tokens.length) {
    return { ok: false, text: '', reason: '译文占位符数量与原文不一致' }
  }
  const indices: number[] = []
  const re = new RegExp(SENTINEL_RE.source, 'g')
  let match: RegExpExecArray | null
  let matchedChars = 0
  while ((match = re.exec(translated)) !== null) {
    const index = Number(match[1])
    if (!Number.isInteger(index) || index < 0 || index >= tokens.length) {
      return { ok: false, text: '', reason: '译文包含未知占位符' }
    }
    indices.push(index)
    matchedChars += match[0].length
  }
  if (indices.length !== tokens.length) {
    return { ok: false, text: '', reason: '译文占位符格式损坏' }
  }
  const seen = new Set<number>()
  for (const index of indices) {
    if (seen.has(index)) return { ok: false, text: '', reason: '译文占位符重复' }
    seen.add(index)
  }

  // Placeholders keep their original relative order; glossary terms may move
  // with Chinese word order.
  const placeholderOrder: number[] = []
  tokens.forEach((token, index) => {
    if (token.kind === 'placeholder') placeholderOrder.push(index)
  })
  const translatedPlaceholderOrder = indices.filter((index) => tokens[index].kind === 'placeholder')
  if (JSON.stringify(placeholderOrder) !== JSON.stringify(translatedPlaceholderOrder)) {
    return { ok: false, text: '', reason: '译文占位符顺序与原文不一致' }
  }

  let restored = ''
  let last = 0
  const replaceRe = new RegExp(SENTINEL_RE.source, 'g')
  let hit: RegExpExecArray | null
  while ((hit = replaceRe.exec(translated)) !== null) {
    restored += translated.slice(last, hit.index)
    restored += tokens[Number(hit[1])].restore
    last = hit.index + hit[0].length
  }
  restored += translated.slice(last)

  const expectedPlaceholders = extractPlaceholders(source)
  const actualPlaceholders = extractPlaceholders(restored)
  if (JSON.stringify(expectedPlaceholders) !== JSON.stringify(actualPlaceholders)) {
    return { ok: false, text: '', reason: '译文新增了占位符/格式符' }
  }
  return { ok: true, text: restored }
}
