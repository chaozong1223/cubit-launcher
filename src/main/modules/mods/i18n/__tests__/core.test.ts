import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeFsPort } from '../../../../core/ports'
import { TranslationCache, translationCacheKey } from '../cache'
import {
  BASE_GLOSSARY,
  buildGlossary,
  extractGlossary,
  glossaryVersionOf,
  loadGlossary,
  saveGlossary,
} from '../glossary'
import { extractPlaceholders, protectText, restoreAndValidate } from '../guard'
import {
  langFormatFromName,
  parseLangDot,
  parseLangJson,
  serializeLang,
  serializeLangDot,
  serializeLangJson,
} from '../lang'
import { resourcePackFormat } from '../packFormat'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

describe('language files', () => {
  it('parses flat JSON string maps and reports non-string values', () => {
    const parsed = parseLangJson(
      JSON.stringify({ item: 'Item', nested: { a: 1 }, number: 5, emptyKey: 'ok', '  ': 'bad' }),
    )
    expect(parsed.entries).toEqual({ item: 'Item', emptyKey: 'ok' })
    expect(parsed.problems).toHaveLength(3)
    expect(parseLangJson('{ broken').problems).toEqual(['JSON 解析失败'])
    expect(parseLangJson('[]').entries).toEqual({})
  })

  it('parses legacy .lang lines, ignoring comments, blank lines and broken rows', () => {
    const parsed = parseLangDot(
      '\uFEFF# comment\n\nitem.sword=Sword\nbad line\nnoValue=\n=blankKey\nentity.a= A = B \n',
    )
    expect(parsed.entries).toEqual({ 'item.sword': 'Sword', 'entity.a': 'A = B' })
    expect(parsed.problems.length).toBe(3)
  })

  it('round-trips JSON and .lang serialization with sorted keys', () => {
    const entries = { b: '乙', a: '甲' }
    expect(parseLangJson(serializeLangJson(entries)).entries).toEqual(entries)
    expect(parseLangDot(serializeLangDot(entries)).entries).toEqual(entries)
    expect(serializeLang(entries, 'json')).toContain('"a": "甲"')
    expect(serializeLang(entries, 'lang')).toBe('a=甲\nb=乙\n')
    expect(langFormatFromName('zh_cn.json')).toBe('json')
    expect(langFormatFromName('en_us.lang')).toBe('lang')
    expect(langFormatFromName('readme.txt')).toBeNull()
  })
})

describe('translation guard', () => {
  it('protects every placeholder class and restores them unchanged', () => {
    const source = '§aUse %s and %1$s with %d (%.2f%%) {0} {name} \\n <red>https://example.com/a?b=1</red>'
    const protectedText = protectText(source)
    expect(protectedText.tokens.length).toBeGreaterThanOrEqual(10)
    expect(protectedText.text).not.toContain('%s')
    expect(protectedText.text).not.toContain('https://')
    expect(protectedText.text).not.toContain('§a')
    expect(extractPlaceholders(source)).toEqual([
      '§a',
      '%s',
      '%1$s',
      '%d',
      '%.2f',
      '%%',
      '{0}',
      '{name}',
      '\\n',
      '<red>',
      'https://example.com/a?b=1',
      '</red>',
    ])
    // "translate" by prefixing Chinese and keeping every sentinel verbatim.
    const translated = `译文：${protectedText.text}`
    const result = restoreAndValidate(source, translated)
    expect(result.ok).toBe(true)
    expect(result.text).toBe(`译文：${source}`)
  })

  it('does not touch a percent sign that is not a format specifier', () => {
    expect(extractPlaceholders('50% off %s')).toEqual(['%s'])
  })

  it('rejects missing, duplicated, unknown or reordered placeholders', () => {
    const source = 'Hello %s of %d'
    const protectedText = protectText(source)
    const [first, second] = ['\uE0000\uE001', '\uE0001\uE001']
    expect(restoreAndValidate(source, '你好').ok).toBe(false)
    expect(restoreAndValidate(source, `你好 ${first}`).ok).toBe(false)
    expect(restoreAndValidate(source, `你好 ${first} ${first}`).ok).toBe(false)
    expect(restoreAndValidate(source, `你好 ${first} ${second}`).ok).toBe(true)
    expect(restoreAndValidate(source, `你好 ${second} ${first}`).ok).toBe(false) // reordered
    expect(restoreAndValidate(source, `${first} ${second}`).ok).toBe(true)
    expect(restoreAndValidate(source, `${protectedText.text} 额外 %s`).ok).toBe(false) // new token
    expect(restoreAndValidate(source, '\uE0009\uE001').reason).toMatch(/未知|损坏|不一致/)
    expect(restoreAndValidate('plain', '包含\uE0000\uE001').ok).toBe(false)
    expect(restoreAndValidate('plain', '   ').ok).toBe(false)
  })

  it('rejects newly introduced placeholders when the source has none', () => {
    expect(restoreAndValidate('Hello', '你好').ok).toBe(true)
    expect(restoreAndValidate('Hello', '你好 %s').ok).toBe(false)
    expect(restoreAndValidate('Hello', '你好 §a').ok).toBe(false)
  })

  it('protects glossary terms on word boundaries and restores fixed Chinese', () => {
    const glossary = { Sword: '剑', Diamond: '钻石', Swordfish: '剑鱼' }
    const source = 'A Diamond Sword and a Swordfish'
    const protectedText = protectText(source, glossary)
    expect(protectedText.text).not.toContain('Diamond')
    expect(protectedText.text).not.toContain('Swordfish')
    expect(protectedText.tokens.filter((token) => token.kind === 'glossary')).toHaveLength(3)
    // Translation may move glossary terms but keeps every sentinel once.
    const reversed = [...protectedText.text.matchAll(/\uE000\d+\uE001/g)].map((m) => m[0]).reverse()
    const result = restoreAndValidate(source, reverseWith(reversed), glossary)
    expect(result.ok).toBe(true)
    expect(result.text).toContain('钻石')
    expect(result.text).toContain('剑')
    expect(result.text).toContain('剑鱼')
    // "Sword" must not match inside "Swordfish" when only Sword is known.
    const p2 = protectText('Swordfish', { Sword: '剑' })
    expect(p2.text).toBe('Swordfish')
  })
})

function reverseWith(sentinels: string[]): string {
  // Put every sentinel back in reverse order separated by spaces.
  return sentinels.join(' ')
}

describe('glossary extraction', () => {
  it('keeps only terms seen twice with one consistent translation', () => {
    const extracted = extractGlossary([
      { key: 'item.a', en: 'Mana Crystal', zh: '魔力水晶' },
      { key: 'item.b', en: 'Mana Crystal', zh: '魔力水晶' },
      { key: 'item.c', en: 'Odd Thing', zh: '奇怪的东西' },
      { key: 'item.d', en: 'Odd Thing', zh: '怪东西' },
      { key: 'item.e', en: 'Once Only', zh: '仅一次' },
      { key: 'item.f', en: 'Bad %s', zh: '坏 %s' },
      { key: 'item.g', en: 'Bad %s', zh: '坏 %s' },
    ])
    expect(extracted).toEqual({ 'Mana Crystal': '魔力水晶' })
    const glossary = buildGlossary([
      { key: 'item.a', en: 'Mana Crystal', zh: '魔力水晶' },
      { key: 'item.b', en: 'Mana Crystal', zh: '魔力水晶' },
      { key: 'item.c', en: 'Diamond', zh: '错误叫法' },
    ])
    // Base table wins over conflicting extracted terms.
    expect(glossary.entries.Diamond).toBe(BASE_GLOSSARY.Diamond)
    expect(glossary.entries['Mana Crystal']).toBe('魔力水晶')
    expect(glossary.version).toBe(glossaryVersionOf(glossary.entries))
    const other = buildGlossary([{ key: 'x', en: 'Other Term', zh: '另' }, { key: 'y', en: 'Other Term', zh: '另' }])
    expect(other.version).not.toBe(glossary.version)
  })

  it('loads and saves glossary files with a recomputed version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-glossary-'))
    dirs.push(dir)
    const file = path.join(dir, 'glossary.json')
    const fsPort = nodeFsPort()
    expect(loadGlossary(fsPort, file)).toBeNull()
    const glossary = buildGlossary([])
    saveGlossary(fsPort, file, { version: 'wrong-version', entries: glossary.entries })
    const loaded = loadGlossary(fsPort, file)
    expect(loaded?.version).toBe(glossary.version)
    expect(loaded?.entries).toEqual(glossary.entries)
  })
})

describe('translation cache', () => {
  it('keys include provider, model, languages, glossary, prompt version and text', () => {
    const base = {
      provider: 'deepl',
      model: 'default',
      glossaryVersion: 'g1',
      sourceText: 'Hello',
    }
    const key = translationCacheKey(base)
    expect(translationCacheKey({ ...base })).toBe(key)
    expect(translationCacheKey({ ...base, provider: 'ollama' })).not.toBe(key)
    expect(translationCacheKey({ ...base, model: 'm2' })).not.toBe(key)
    expect(translationCacheKey({ ...base, glossaryVersion: 'g2' })).not.toBe(key)
    expect(translationCacheKey({ ...base, promptVersion: 'p2' })).not.toBe(key)
    expect(translationCacheKey({ ...base, targetLang: 'zh_tw' })).not.toBe(key)
    expect(translationCacheKey({ ...base, sourceText: 'Hello!' })).not.toBe(key)
  })

  it('persists per provider, reloads, counts hits/misses and clears', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-i18n-cache-'))
    dirs.push(dir)
    const cacheDir = path.join(dir, 'cache')
    const fsPort = nodeFsPort()
    const cache = new TranslationCache(fsPort, cacheDir)
    cache.load()
    expect(cache.size()).toBe(0)
    cache.set('deepl', 'k1', '译文一')
    cache.set('deepl', 'k2', '译文二')
    cache.set('ollama', 'k3', '译文三')
    cache.flush()
    expect(fs.existsSync(path.join(cacheDir, 'deepl.json'))).toBe(true)
    expect(fs.existsSync(path.join(cacheDir, 'ollama.json'))).toBe(true)

    const reloaded = new TranslationCache(fsPort, cacheDir)
    reloaded.load()
    expect(reloaded.size()).toBe(3)
    expect(reloaded.lookup('deepl', 'k1')).toBe('译文一')
    expect(reloaded.lookup('deepl', 'missing')).toBeNull()
    expect(reloaded.hits).toBe(1)
    expect(reloaded.misses).toBe(1)
    expect(reloaded.clear()).toBe(3)
    expect(reloaded.size()).toBe(0)
    expect(fs.existsSync(path.join(cacheDir, 'deepl.json'))).toBe(false)
  })

  it('ignores corrupt cache files instead of throwing', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-i18n-cache-'))
    dirs.push(dir)
    fs.writeFileSync(path.join(dir, 'deepl.json'), '{ not json', 'utf8')
    const cache = new TranslationCache(nodeFsPort(), dir)
    cache.load()
    expect(cache.size()).toBe(0)
  })
})

describe('resource pack formats', () => {
  it('maps Minecraft versions to pack_format and supported_formats', () => {
    expect(resourcePackFormat('1.12.2')).toEqual({ packFormat: 3 })
    expect(resourcePackFormat('1.13.2')).toEqual({ packFormat: 4 })
    expect(resourcePackFormat('1.14.4')).toEqual({ packFormat: 4 })
    expect(resourcePackFormat('1.15.2')).toEqual({ packFormat: 5 })
    expect(resourcePackFormat('1.16.1')).toEqual({ packFormat: 5 })
    expect(resourcePackFormat('1.16.5')).toEqual({ packFormat: 6 })
    expect(resourcePackFormat('1.17.1')).toEqual({ packFormat: 7 })
    expect(resourcePackFormat('1.18.2')).toEqual({ packFormat: 8 })
    expect(resourcePackFormat('1.19.2')).toEqual({ packFormat: 9 })
    expect(resourcePackFormat('1.19.3')).toEqual({ packFormat: 12 })
    expect(resourcePackFormat('1.19.4')).toEqual({ packFormat: 13 })
    expect(resourcePackFormat('1.20.1')).toEqual({ packFormat: 15 })
    expect(resourcePackFormat('1.20.2')).toEqual({ packFormat: 18, supportedFormats: [18, 22] })
    expect(resourcePackFormat('1.20.4')).toEqual({ packFormat: 22, supportedFormats: [18, 22] })
    expect(resourcePackFormat('1.20.6')).toEqual({ packFormat: 32, supportedFormats: [32, 32] })
    expect(resourcePackFormat('1.21.1')).toEqual({ packFormat: 34, supportedFormats: [34, 34] })
    expect(resourcePackFormat('1.21.4')).toEqual({ packFormat: 46, supportedFormats: [46, 46] })
    expect(resourcePackFormat('1.21.5')).toEqual({ packFormat: 55, supportedFormats: [55, 55] })
    expect(resourcePackFormat('1.22.0')).toBeNull()
    expect(resourcePackFormat('snapshot-24w01a')).toBeNull()
    expect(resourcePackFormat(null)).toBeNull()
  })
})
