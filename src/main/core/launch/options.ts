import path from 'node:path'
import type { FsPort } from '../ports'

export const DEFAULT_GAME_LANGUAGE = 'zh_cn'
const LANGUAGE_PATTERN = /^[a-z]{2,3}(?:_[A-Za-z0-9]+)?$/

export interface GameLanguageResult {
  path: string
  backupPath: string | null
  changed: boolean
  language: string | null
}

/** `null`/empty means "follow the game"; invalid values are ignored. */
export function normalizeGameLanguage(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const trimmed = value.trim()
  if (!trimmed || trimmed === 'follow' || trimmed === 'auto') return null
  return LANGUAGE_PATTERN.test(trimmed) ? trimmed : null
}

/**
 * Writes `lang:<code>` into the actual gameDir/options.txt (plan.cwd).
 * Other keys, key order and CRLF are preserved; the existing file is backed up
 * once as options.txt.bak. Called before every launch so an in-game language
 * change is overridden by the launcher setting.
 */
export function applyGameLanguage(
  fs: FsPort,
  gameDir: string,
  language: string | null | undefined,
): GameLanguageResult {
  const code = normalizeGameLanguage(language)
  const optionsPath = path.join(gameDir, 'options.txt')
  const backupPath = `${optionsPath}.bak`
  if (code === null) {
    return { path: optionsPath, backupPath: null, changed: false, language: null }
  }
  const existed = fs.exists(optionsPath)
  if (existed && !fs.exists(backupPath)) {
    fs.copyFile(optionsPath, backupPath)
  }
  fs.mkdirp(gameDir)
  const original = existed ? fs.readText(optionsPath) : ''
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.length > 0 ? original.split(/\r?\n/) : []
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const next: string[] = []
  let replaced = false
  for (const line of lines) {
    if (/^lang\s*:/.test(line)) {
      if (!replaced) {
        next.push(`lang:${code}`)
        replaced = true
      }
      continue
    }
    next.push(line)
  }
  if (!replaced) next.push(`lang:${code}`)
  const contents = `${next.join(eol)}${eol}`
  if (!existed || original !== contents) {
    fs.writeTextAtomic(optionsPath, contents)
  }
  return {
    path: optionsPath,
    backupPath: existed ? backupPath : null,
    changed: !existed || original !== contents,
    language: code,
  }
}

export { LANGUAGE_PATTERN }

export interface GameFullscreenResult {
  path: string
  changed: boolean
  /** What the file said before (null when the file or the key is absent). */
  previous: boolean | null
  fullscreen: boolean
}

/**
 * Align `fullscreen:` in options.txt with the launcher's window setting.
 *
 * Minecraft 1.12.2 uses LWJGL2, whose `ChangeDisplaySettings` fullscreen call
 * fails on this class of machine (`LWJGLException: Failed to set display mode
 * (-1)`) and takes the OpenGL context down with it — the game then dies with
 * "Pixel format not accelerated". `options.txt` wins over `--width/--height`,
 * so a player who pressed F11 once would keep crashing on every launch until
 * they found that setting again. The launcher setting is the source of truth.
 */
export function applyGameFullscreen(
  fs: FsPort,
  gameDir: string,
  fullscreen: boolean,
): GameFullscreenResult {
  const optionsPath = path.join(gameDir, 'options.txt')
  if (!fs.exists(optionsPath)) {
    return { path: optionsPath, changed: false, previous: null, fullscreen }
  }
  const original = fs.readText(optionsPath)
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const desired = `fullscreen:${fullscreen ? 'true' : 'false'}`
  const next: string[] = []
  let previous: boolean | null = null
  let replaced = false
  for (const line of lines) {
    const match = /^fullscreen\s*:\s*(\w+)/.exec(line)
    if (match) {
      if (!replaced) {
        previous = match[1]?.toLowerCase() === 'true'
        next.push(desired)
        replaced = true
      }
      continue
    }
    next.push(line)
  }
  if (!replaced) next.push(desired)
  const contents = `${next.join(eol)}${eol}`
  const changed = original !== contents
  if (changed) fs.writeTextAtomic(optionsPath, contents)
  return { path: optionsPath, changed, previous, fullscreen }
}

// ---------- resource pack + language application (automatic localization) ----------

export interface ResourcePackOptionsState {
  path: string
  exists: boolean
  language: string | null
  resourcePacks: string[]
}

export interface I18nResourcePackResult {
  path: string
  changed: boolean
  backupPath: string
  previousLanguage: string | null
}

export interface RestoreI18nResourcePackResult {
  path: string
  changed: boolean
  restoredLanguage: string | null
}

interface I18nOptionsBackup {
  schemaVersion: 1
  existed: boolean
  hadLang: boolean
  language: string | null
}

const RESOURCE_PACKS_LINE = /^resourcePacks\s*:/
const LANG_LINE = /^lang\s*:/

function optionsLines(original: string): { lines: string[]; eol: string } {
  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const lines = original.length > 0 ? original.split(/\r?\n/) : []
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return { lines, eol }
}

function parseResourcePacksLine(line: string): string[] {
  const colon = line.indexOf(':')
  if (colon < 0) return []
  try {
    const parsed = JSON.parse(line.slice(colon + 1).trim()) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    // Malformed list: treat as empty instead of throwing on the user's file.
    return []
  }
}

function readOptionsBackup(fs: FsPort, backupPath: string): I18nOptionsBackup | null {
  try {
    if (!fs.exists(backupPath)) return null
    const parsed = JSON.parse(fs.readText(backupPath)) as Partial<I18nOptionsBackup>
    if (parsed.schemaVersion !== 1 || typeof parsed.hadLang !== 'boolean') return null
    return {
      schemaVersion: 1,
      existed: parsed.existed === true,
      hadLang: parsed.hadLang,
      language: typeof parsed.language === 'string' ? parsed.language : null,
    }
  } catch {
    return null
  }
}

/** Read `lang:` and `resourcePacks:[...]` from options.txt without modifying it. */
export function readResourcePackOptions(fs: FsPort, gameDir: string): ResourcePackOptionsState {
  const optionsPath = path.join(gameDir, 'options.txt')
  const exists = fs.exists(optionsPath)
  let language: string | null = null
  let resourcePacks: string[] = []
  if (exists) {
    const original = fs.readText(optionsPath)
    const { lines } = optionsLines(original)
    for (const line of lines) {
      const lang = /^lang\s*:\s*(.*)$/.exec(line)
      if (lang && language === null) language = lang[1].trim() || null
      if (RESOURCE_PACKS_LINE.test(line) && resourcePacks.length === 0) {
        resourcePacks = parseResourcePacksLine(line)
      }
    }
  }
  return { path: optionsPath, exists, language, resourcePacks }
}

/**
 * Add `packId` at the end of `resourcePacks:[...]` and set `lang:<language>`,
 * preserving every other line and CRLF. Before the first change a small
 * `options.txt.cubit-i18n-bak` records the user's original `lang` so that
 * `restoreI18nResourcePack` can undo only this launcher's change.
 */
export function applyI18nResourcePack(
  fs: FsPort,
  gameDir: string,
  input: { packId: string; language: string },
): I18nResourcePackResult {
  const optionsPath = path.join(gameDir, 'options.txt')
  const backupPath = `${optionsPath}.cubit-i18n-bak`
  const existed = fs.exists(optionsPath)
  const original = existed ? fs.readText(optionsPath) : ''
  const { lines, eol } = optionsLines(original)
  let backup = readOptionsBackup(fs, backupPath)
  if (!backup) {
    let hadLang = false
    let previousLanguage: string | null = null
    for (const line of lines) {
      const match = /^lang\s*:\s*(.*)$/.exec(line)
      if (match) {
        hadLang = true
        previousLanguage = match[1].trim()
        break
      }
    }
    backup = { schemaVersion: 1, existed, hadLang, language: previousLanguage }
    fs.mkdirp(gameDir)
    fs.writeTextAtomic(backupPath, `${JSON.stringify(backup, null, 2)}\n`)
  }

  const next: string[] = []
  let packsDone = false
  let langDone = false
  for (const line of lines) {
    if (RESOURCE_PACKS_LINE.test(line)) {
      if (packsDone) continue
      packsDone = true
      const current = parseResourcePacksLine(line).filter((id) => id !== input.packId)
      current.push(input.packId)
      next.push(`resourcePacks:${JSON.stringify([...new Set(current)])}`)
      continue
    }
    if (LANG_LINE.test(line)) {
      if (langDone) continue
      langDone = true
      next.push(`lang:${input.language}`)
      continue
    }
    next.push(line)
  }
  if (!packsDone) next.push(`resourcePacks:${JSON.stringify([input.packId])}`)
  if (!langDone) next.push(`lang:${input.language}`)
  const contents = `${next.join(eol)}${eol}`
  const changed = !existed || original !== contents
  if (changed) fs.writeTextAtomic(optionsPath, contents)
  return {
    path: optionsPath,
    changed,
    backupPath,
    previousLanguage: backup.language,
  }
}

/**
 * Undo `applyI18nResourcePack`: remove only this pack id from the current
 * `resourcePacks:[...]` (other packs and their order are preserved) and restore
 * the language recorded in the backup. Without a backup only the pack id is
 * removed and `lang:` is left untouched.
 */
export function restoreI18nResourcePack(
  fs: FsPort,
  gameDir: string,
  input: { packId: string },
): RestoreI18nResourcePackResult {
  const optionsPath = path.join(gameDir, 'options.txt')
  const backupPath = `${optionsPath}.cubit-i18n-bak`
  const backup = readOptionsBackup(fs, backupPath)
  let changed = false
  let restoredLanguage: string | null = backup?.hadLang ? backup.language : null
  if (fs.exists(optionsPath)) {
    const original = fs.readText(optionsPath)
    const { lines, eol } = optionsLines(original)
    const next: string[] = []
    let packsDone = false
    let langDone = false
    for (const line of lines) {
      if (RESOURCE_PACKS_LINE.test(line)) {
        if (packsDone) continue
        packsDone = true
        const current = parseResourcePacksLine(line).filter((id) => id !== input.packId)
        next.push(`resourcePacks:${JSON.stringify(current)}`)
        continue
      }
      if (LANG_LINE.test(line)) {
        if (backup) {
          if (langDone) continue
          langDone = true
          if (backup.hadLang && backup.language !== null) next.push(`lang:${backup.language}`)
          continue
        }
        next.push(line)
        langDone = true
        continue
      }
      next.push(line)
    }
    if (backup && backup.hadLang && backup.language !== null && !langDone) {
      next.push(`lang:${backup.language}`)
    }
    const contents = `${next.join(eol)}${eol}`
    changed = contents !== original
    if (changed) fs.writeTextAtomic(optionsPath, contents)
    if (!restoredLanguage && !backup) {
      restoredLanguage = readResourcePackOptions(fs, gameDir).language
    }
  }
  if (backup) fs.remove(backupPath)
  return { path: optionsPath, changed, restoredLanguage }
}
