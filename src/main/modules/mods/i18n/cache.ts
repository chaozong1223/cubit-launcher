import crypto from 'node:crypto'
import path from 'node:path'
import type { FsPort } from '../../../core/ports'

/**
 * Persistent machine-translation cache.
 *
 * Only validated translations are stored. Keys include provider, model, both
 * languages, glossary version, prompt version and the source text, so changing
 * any of them misses on purpose. Files are split per provider and written
 * atomically; the cache is shared across instances.
 */

export const I18N_PROMPT_VERSION = 'p1'
export const I18N_SRC_LANG = 'en_us'
export const I18N_TARGET_LANG = 'zh_cn'

export interface CacheKeyInput {
  provider: string
  model: string
  glossaryVersion: string
  sourceText: string
  srcLang?: string
  targetLang?: string
  promptVersion?: string
}

export function translationCacheKey(input: CacheKeyInput): string {
  const parts = [
    input.provider,
    input.model,
    input.srcLang ?? I18N_SRC_LANG,
    input.targetLang ?? I18N_TARGET_LANG,
    input.glossaryVersion,
    input.promptVersion ?? I18N_PROMPT_VERSION,
    input.sourceText,
  ]
  return crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex')
}

function safeProviderName(provider: string): string {
  return provider.replace(/[^a-z0-9_-]/gi, '_')
}

export class TranslationCache {
  private readonly maps = new Map<string, Map<string, string>>()
  private readonly dirty = new Set<string>()
  hits = 0
  misses = 0

  constructor(
    private readonly fs: FsPort,
    private readonly dir: string,
  ) {}

  load(): void {
    this.maps.clear()
    this.dirty.clear()
    if (!this.fs.exists(this.dir)) return
    let names: string[] = []
    try {
      names = this.fs.readDir(this.dir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.json')) continue
      const provider = name.slice(0, -'.json'.length)
      try {
        const parsed = JSON.parse(this.fs.readText(path.join(this.dir, name))) as {
          entries?: Record<string, unknown>
        }
        const map = new Map<string, string>()
        if (parsed && typeof parsed.entries === 'object' && parsed.entries) {
          for (const [key, value] of Object.entries(parsed.entries)) {
            if (typeof value === 'string' && value.length > 0) map.set(key, value)
          }
        }
        this.maps.set(provider, map)
      } catch {
        // A corrupt cache file must never break localization.
      }
    }
  }

  lookup(provider: string, key: string): string | null {
    const value = this.maps.get(safeProviderName(provider))?.get(key)
    if (value !== undefined) {
      this.hits += 1
      return value
    }
    this.misses += 1
    return null
  }

  set(provider: string, key: string, value: string): void {
    const name = safeProviderName(provider)
    let map = this.maps.get(name)
    if (!map) {
      map = new Map<string, string>()
      this.maps.set(name, map)
    }
    if (map.get(key) === value) return
    map.set(key, value)
    this.dirty.add(name)
  }

  /** Persist every dirty provider file atomically. */
  flush(): void {
    for (const provider of [...this.dirty]) {
      const map = this.maps.get(provider) ?? new Map<string, string>()
      const entries: Record<string, string> = {}
      for (const key of [...map.keys()].sort()) entries[key] = map.get(key) as string
      this.fs.mkdirp(this.dir)
      this.fs.writeTextAtomic(
        path.join(this.dir, `${provider}.json`),
        `${JSON.stringify({ schemaVersion: 1, entries }, null, 0)}\n`,
      )
      this.dirty.delete(provider)
    }
  }

  size(): number {
    let total = 0
    for (const map of this.maps.values()) total += map.size
    return total
  }

  /** Remove every cached provider file; returns how many entries were dropped. */
  clear(): number {
    const count = this.size()
    if (this.fs.exists(this.dir)) {
      for (const name of this.fs.readDir(this.dir)) {
        if (name.toLowerCase().endsWith('.json')) this.fs.remove(path.join(this.dir, name))
      }
    }
    this.maps.clear()
    this.dirty.clear()
    return count
  }
}
