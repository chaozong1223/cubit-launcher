import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AppError } from '@shared/errors'
import {
  applyI18nResourcePack,
  readResourcePackOptions,
  restoreI18nResourcePack,
} from '../../../../core/launch/options'
import { nodeFsPort } from '../../../../core/ports'
import { ZipArchive } from '../../../../core/zip/reader'
import { buildResourcePack, I18N_PACK_ID, writeResourcePack } from '../pack'
import { I18nProviderError } from '../providers/types'
import { I18nSettingsStore, i18nSettingsFile, type I18nCipher } from '../settings'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-i18n-pack-'))
  dirs.push(dir)
  return dir
}

function fakeCipher(): I18nCipher {
  return {
    available: true,
    backend: 'test',
    encrypt: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decrypt: (encrypted) => {
      const text = encrypted.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('cannot decrypt')
      return text.slice(4)
    },
  }
}

describe('resource pack generation', () => {
  it('writes pack.mcmeta, zh_cn language files, report and CFPA attribution', () => {
    const built = buildResourcePack({
      mcVersion: '1.20.1',
      namespaces: [
        { ns: 'example', entries: { b: '乙', a: '甲' } },
        { ns: 'empty', entries: {} },
      ],
      report: { hello: 'report' },
      includeCfpa: true,
      now: new Date(1_700_000_000_000),
    })
    expect(built.packFormat).toBe(15)
    expect(built.format).toBe('json')
    const archive = ZipArchive.open(built.buffer)
    const names = archive.entries.map((entry) => entry.name).sort()
    expect(names).toEqual([
      'LICENSE-CFPA.txt',
      'assets/example/lang/zh_cn.json',
      'cubit-i18n-report.json',
      'pack.mcmeta',
    ])
    const mcmeta = JSON.parse(archive.read('pack.mcmeta').toString('utf8')) as {
      pack: { pack_format: number; description: string; supported_formats?: unknown }
    }
    expect(mcmeta.pack.pack_format).toBe(15)
    expect(mcmeta.pack.supported_formats).toBeUndefined()
    expect(mcmeta.pack.description).toContain('Cubit')
    expect(JSON.parse(archive.read('assets/example/lang/zh_cn.json').toString('utf8'))).toEqual({
      a: '甲',
      b: '乙',
    })
    expect(JSON.parse(archive.read('cubit-i18n-report.json').toString('utf8'))).toEqual({
      hello: 'report',
    })
    const license = archive.read('LICENSE-CFPA.txt').toString('utf8')
    expect(license).toContain('CC BY-NC-SA 4.0')
    expect(license).toContain('CFPAOrg/Minecraft-Mod-Language-Package')
  })

  it('uses supported_formats for 1.20.2+, .lang for 1.12.2 and omits the license without CFPA', () => {
    const modern = buildResourcePack({
      mcVersion: '1.20.2',
      namespaces: [{ ns: 'a', entries: { k: '译' } }],
      report: {},
      includeCfpa: false,
    })
    const modernMeta = JSON.parse(ZipArchive.open(modern.buffer).read('pack.mcmeta').toString('utf8'))
    expect(modernMeta.pack.pack_format).toBe(18)
    expect(modernMeta.pack.supported_formats).toEqual([18, 22])
    expect(ZipArchive.open(modern.buffer).entry('LICENSE-CFPA.txt')).toBeNull()

    const legacy = buildResourcePack({
      mcVersion: '1.12.2',
      namespaces: [{ ns: 'a', entries: { k: '译' } }],
      report: {},
      includeCfpa: false,
    })
    const legacyArchive = ZipArchive.open(legacy.buffer)
    expect(legacyArchive.entry('assets/a/lang/zh_cn.lang')).not.toBeNull()
    expect(legacyArchive.read('assets/a/lang/zh_cn.lang').toString('utf8')).toBe('k=译\n')
    expect(legacyArchive.entry('assets/a/lang/zh_cn.json')).toBeNull()
  })

  it('refuses an unknown Minecraft version', () => {
    expect(() =>
      buildResourcePack({
        mcVersion: 'snapshot-24w01a',
        namespaces: [{ ns: 'a', entries: { k: '译' } }],
        report: {},
        includeCfpa: false,
      }),
    ).toThrowError(expect.objectContaining({ code: 'MODS.I18N_PACK_FORMAT' }))
  })

  it('writes the pack atomically and replaces an existing file', () => {
    const root = tempDir()
    const fsPort = nodeFsPort()
    const first = buildResourcePack({
      mcVersion: '1.20.1',
      namespaces: [{ ns: 'a', entries: { k: '一' } }],
      report: {},
      includeCfpa: false,
      now: new Date(1_700_000_000_000),
    })
    const written = writeResourcePack(fsPort, root, first.buffer)
    expect(written.replaced).toBe(false)
    expect(written.path).toBe(path.join(root, 'resourcepacks', 'CubitAutoZhCn.zip'))
    expect(fs.readFileSync(written.path)).toEqual(first.buffer)
    const second = buildResourcePack({
      mcVersion: '1.20.1',
      namespaces: [{ ns: 'a', entries: { k: '二' } }],
      report: {},
      includeCfpa: false,
      now: new Date(1_700_000_100_000),
    })
    const again = writeResourcePack(fsPort, root, second.buffer)
    expect(again.replaced).toBe(true)
    expect(fs.readFileSync(written.path)).toEqual(second.buffer)
    expect(fs.readdirSync(path.join(root, 'resourcepacks'))).toEqual(['CubitAutoZhCn.zip'])
  })
})

describe('options.txt resource pack helpers', () => {
  it('adds the pack last, sets lang:zh_cn, preserves CRLF/other keys and restores the original language', () => {
    const root = tempDir()
    const fsPort = nodeFsPort()
    const optionsPath = path.join(root, 'options.txt')
    const original =
      'version:3465\r\nlang:en_us\r\nresourcePacks:["vanilla","file/user.zip"]\r\nfullscreen:true\r\n'
    fs.writeFileSync(optionsPath, original, 'utf8')

    const applied = applyI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID, language: 'zh_cn' })
    expect(applied.changed).toBe(true)
    expect(applied.previousLanguage).toBe('en_us')
    const text = fs.readFileSync(optionsPath, 'utf8')
    expect(text).toBe(
      'version:3465\r\nlang:zh_cn\r\nresourcePacks:["vanilla","file/user.zip","file/CubitAutoZhCn.zip"]\r\nfullscreen:true\r\n',
    )
    expect(readResourcePackOptions(fsPort, root)).toMatchObject({
      exists: true,
      language: 'zh_cn',
      resourcePacks: ['vanilla', 'file/user.zip', 'file/CubitAutoZhCn.zip'],
    })
    const backup = JSON.parse(fs.readFileSync(`${optionsPath}.cubit-i18n-bak`, 'utf8'))
    expect(backup).toMatchObject({ schemaVersion: 1, existed: true, hadLang: true, language: 'en_us' })

    // Applying twice does not duplicate the pack and keeps the original backup.
    applyI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID, language: 'zh_cn' })
    expect(fs.readFileSync(optionsPath, 'utf8')).toBe(text)
    expect(fs.readFileSync(`${optionsPath}.cubit-i18n-bak`, 'utf8')).toContain('"language": "en_us"')

    // The user changes another pack after applying; restore keeps that change.
    fs.writeFileSync(optionsPath, text.replace('file/user.zip', 'file/user2.zip'), 'utf8')
    const restored = restoreI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID })
    expect(restored.restoredLanguage).toBe('en_us')
    expect(restored.changed).toBe(true)
    expect(fs.readFileSync(optionsPath, 'utf8')).toBe(
      'version:3465\r\nlang:en_us\r\nresourcePacks:["vanilla","file/user2.zip"]\r\nfullscreen:true\r\n',
    )
    expect(fs.existsSync(`${optionsPath}.cubit-i18n-bak`)).toBe(false)
  })

  it('removes the lang line on restore when options.txt originally had none', () => {
    const root = tempDir()
    const fsPort = nodeFsPort()
    const optionsPath = path.join(root, 'options.txt')
    fs.writeFileSync(optionsPath, 'resourcePacks:["vanilla"]\n', 'utf8')
    applyI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID, language: 'zh_cn' })
    expect(fs.readFileSync(optionsPath, 'utf8')).toContain('lang:zh_cn')
    const restored = restoreI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID })
    expect(restored.restoredLanguage).toBeNull()
    expect(fs.readFileSync(optionsPath, 'utf8')).toBe('resourcePacks:["vanilla"]\n')
  })

  it('creates options.txt when missing and removes only launcher entries on restore', () => {
    const root = tempDir()
    const fsPort = nodeFsPort()
    const applied = applyI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID, language: 'zh_cn' })
    expect(applied.previousLanguage).toBeNull()
    const text = fs.readFileSync(path.join(root, 'options.txt'), 'utf8')
    expect(text).toBe('resourcePacks:["file/CubitAutoZhCn.zip"]\nlang:zh_cn\n')
    restoreI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID })
    const restoredText = fs.readFileSync(path.join(root, 'options.txt'), 'utf8')
    expect(restoredText).toBe('resourcePacks:[]\n')
    expect(readResourcePackOptions(fsPort, root).language).toBeNull()
  })

  it('recovers from a malformed resourcePacks line without throwing', () => {
    const root = tempDir()
    const fsPort = nodeFsPort()
    const optionsPath = path.join(root, 'options.txt')
    fs.writeFileSync(optionsPath, 'lang:en_us\nresourcePacks:[oops\nfullscreen:false\n', 'utf8')
    expect(readResourcePackOptions(fsPort, root).resourcePacks).toEqual([])
    expect(() =>
      applyI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID, language: 'zh_cn' }),
    ).not.toThrow()
    const text = fs.readFileSync(optionsPath, 'utf8')
    expect(text).toContain('resourcePacks:["file/CubitAutoZhCn.zip"]')
    expect(text).toContain('fullscreen:false')
    restoreI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID })
    expect(fs.readFileSync(optionsPath, 'utf8')).toBe(
      'lang:en_us\nresourcePacks:[]\nfullscreen:false\n',
    )
  })

  it('restore without a backup leaves lang untouched and only removes the pack id', () => {
    const root = tempDir()
    const fsPort = nodeFsPort()
    const optionsPath = path.join(root, 'options.txt')
    fs.writeFileSync(
      optionsPath,
      'lang:en_us\nresourcePacks:["file/CubitAutoZhCn.zip","file/other.zip"]\n',
      'utf8',
    )
    const restored = restoreI18nResourcePack(fsPort, root, { packId: I18N_PACK_ID })
    expect(fs.readFileSync(optionsPath, 'utf8')).toBe(
      'lang:en_us\nresourcePacks:["file/other.zip"]\n',
    )
    expect(restored.restoredLanguage).toBe('en_us')
  })
})

describe('i18n settings store', () => {
  it('defaults to autoCheck on, machine translation off and DeepL provider', () => {
    const root = tempDir()
    const store = new I18nSettingsStore({ dataRoot: root, cipher: null })
    store.load()
    expect(store.view()).toEqual({
      autoCheck: true,
      allowOnlineTranslate: false,
      provider: 'deepl',
      deepLModel: 'default',
      ollamaModel: 'qwen3:4b',
      ollamaBaseUrl: 'http://127.0.0.1:11434',
      deepLKeyConfigured: false,
      secureStorageAvailable: false,
    })
    expect(store.apiKeyValue()).toBeNull()
  })

  it('validates updates and persists non-secret settings', () => {
    const root = tempDir()
    const store = new I18nSettingsStore({ dataRoot: root, cipher: null })
    store.load()
    const updated = store.update({
      autoCheck: false,
      allowOnlineTranslate: true,
      provider: 'ollama',
      ollamaModel: 'qwen3:8b',
      ollamaBaseUrl: 'http://localhost:11434',
    })
    expect(updated).toMatchObject({
      autoCheck: false,
      allowOnlineTranslate: true,
      provider: 'ollama',
      ollamaModel: 'qwen3:8b',
      ollamaBaseUrl: 'http://localhost:11434',
    })
    expect(() => store.update({ ollamaBaseUrl: 'http://192.168.1.9:11434' })).toThrowError(
      expect.objectContaining({ code: 'MODS.I18N_CONFIG_INVALID' }),
    )
    expect(() => store.update({ ollamaModel: '   ' })).toThrowError(I18nProviderError)
    const reloaded = new I18nSettingsStore({ dataRoot: root, cipher: null })
    reloaded.load()
    expect(reloaded.view().provider).toBe('ollama')
    expect(reloaded.view().allowOnlineTranslate).toBe(true)
    const fileText = fs.readFileSync(i18nSettingsFile(root), 'utf8')
    expect(fileText).not.toContain('memory-key')
  })

  it('encrypts the DeepL key at rest with an available cipher and never returns it in the view', () => {
    const root = tempDir()
    const cipher = fakeCipher()
    const store = new I18nSettingsStore({ dataRoot: root, cipher })
    store.load()
    const view = store.update({ deepLKey: 'deepl-secret-key:fx' })
    expect(view.deepLKeyConfigured).toBe(true)
    expect(view.secureStorageAvailable).toBe(true)
    expect(JSON.stringify(view)).not.toContain('deepl-secret-key')
    expect(store.apiKeyValue()).toBe('deepl-secret-key:fx')
    const fileText = fs.readFileSync(i18nSettingsFile(root), 'utf8')
    expect(fileText).not.toContain('deepl-secret-key')
    const stored = JSON.parse(fileText) as { apiKeyEnc?: string }
    expect(stored.apiKeyEnc).toBe(Buffer.from('enc:deepl-secret-key:fx', 'utf8').toString('base64'))

    const reloaded = new I18nSettingsStore({ dataRoot: root, cipher })
    reloaded.load()
    expect(reloaded.view().deepLKeyConfigured).toBe(true)
    expect(reloaded.apiKeyValue()).toBe('deepl-secret-key:fx')

    reloaded.update({ deepLKey: '' })
    expect(reloaded.apiKeyValue()).toBeNull()
    expect(reloaded.view().deepLKeyConfigured).toBe(false)
    const afterClear = new I18nSettingsStore({ dataRoot: root, cipher })
    afterClear.load()
    expect(afterClear.view().deepLKeyConfigured).toBe(false)
  })

  it('keeps the key in memory only when secure storage is unavailable', () => {
    const root = tempDir()
    const store = new I18nSettingsStore({ dataRoot: root, cipher: null })
    store.load()
    const view = store.update({ deepLKey: 'memory-key' })
    expect(view.deepLKeyConfigured).toBe(true)
    expect(view.secureStorageAvailable).toBe(false)
    expect(store.apiKeyValue()).toBe('memory-key')
    const fileText = fs.readFileSync(i18nSettingsFile(root), 'utf8')
    expect(fileText).not.toContain('memory-key')
    expect((JSON.parse(fileText) as { apiKeyEnc?: string | null }).apiKeyEnc).toBeNull()
    const reloaded = new I18nSettingsStore({ dataRoot: root, cipher: null })
    reloaded.load()
    expect(reloaded.view().deepLKeyConfigured).toBe(false)
  })

  it('reports a decryption failure instead of crashing', () => {
    const root = tempDir()
    const cipher = fakeCipher()
    const file = i18nSettingsFile(root)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      JSON.stringify({
        schemaVersion: 1,
        autoCheck: true,
        allowOnlineTranslate: false,
        provider: 'deepl',
        deepLModel: 'default',
        ollamaModel: 'qwen3:4b',
        ollamaBaseUrl: 'http://127.0.0.1:11434',
        apiKeyEnc: Buffer.from('garbage', 'utf8').toString('base64'),
      }),
      'utf8',
    )
    const store = new I18nSettingsStore({ dataRoot: root, cipher })
    store.load()
    expect(store.decryptFailed).toBe(true)
    expect(store.view().deepLKeyConfigured).toBe(false)
  })
})

describe('AppError code sanity', () => {
  it('uses MODS.I18N_ domain codes', () => {
    const error = new AppError('MODS.I18N_CONFIG_INVALID', 'x')
    expect(error.code.startsWith('MODS.I18N_')).toBe(true)
  })
})
