import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { nodeFsPort } from '../../../../core/ports'
import { createStoredZip } from '../../../../core/zip/writer'
import { readModBundle, listModJars } from '../archive'
import { CfpaIndex, cfpaPaths, md5Hex, resolveCfpa, resolveCfpaChoice } from '../cfpa'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-i18n-archive-'))
  dirs.push(dir)
  return dir
}

function writeJar(target: string, entries: Array<{ name: string; data: string | Buffer }>): void {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(
    target,
    createStoredZip(entries.map((entry) => ({ name: entry.name, data: Buffer.from(entry.data) }))),
  )
}

function fabricMeta(id: string, name = `${id} name`): string {
  return JSON.stringify({ schemaVersion: 1, id, name, version: '1.0.0' })
}

function cfpaZip(namespaces: Record<string, Record<string, string>>): Buffer {
  const entries = [
    { name: 'pack.mcmeta', data: JSON.stringify({ pack: { pack_format: 15, description: 'CFPA' } }) },
  ]
  for (const [ns, map] of Object.entries(namespaces)) {
    entries.push({ name: `assets/${ns}/lang/zh_cn.json`, data: JSON.stringify(map) })
  }
  return createStoredZip(entries.map((entry) => ({ name: entry.name, data: Buffer.from(entry.data) })))
}

function fakeFetch(state: {
  md5Text: string
  zip: Buffer
  fail?: boolean
  calls: string[]
}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    state.calls.push(url)
    if (state.fail) return new Response('upstream down', { status: 503 })
    if (url.endsWith('.md5')) return new Response(state.md5Text, { status: 200 })
    return new Response(new Uint8Array(state.zip), { status: 200 })
  }) as unknown as typeof fetch
}

describe('mod jar language discovery', () => {
  it('reads en_us/zh_cn JSON per namespace and metadata without extracting the jar', () => {
    const root = tempDir()
    const jar = path.join(root, 'example.jar')
    writeJar(jar, [
      { name: 'fabric.mod.json', data: fabricMeta('examplemod', 'Example Mod') },
      {
        name: 'assets/examplemod/lang/en_us.json',
        data: JSON.stringify({ greeting: 'Hello', 'item.examplemod.sword': 'Sword' }),
      },
      { name: 'assets/examplemod/lang/zh_cn.json', data: JSON.stringify({ greeting: '你好' }) },
      { name: 'assets/second/lang/en_us.json', data: JSON.stringify({ only: 'Second' }) },
      { name: 'assets/examplemod/lang/other.json', data: JSON.stringify({ ignored: 1 }) },
    ])
    const bundle = readModBundle(nodeFsPort(), jar, { fileName: 'example.jar' })
    expect(bundle.error).toBeNull()
    expect(bundle.enabled).toBe(true)
    expect(bundle.modId).toBe('examplemod')
    expect(bundle.modName).toBe('Example Mod')
    expect(bundle.namespaces.map((ns) => ns.ns)).toEqual(['examplemod', 'second'])
    const first = bundle.namespaces[0]
    expect(first.en).toEqual({ greeting: 'Hello', 'item.examplemod.sword': 'Sword' })
    expect(first.zh).toEqual({ greeting: '你好' })
    expect(first.enFormat).toBe('json')
    expect(first.zhFormat).toBe('json')
    expect(bundle.namespaces[1].zh).toEqual({})
  })

  it('supports legacy .lang files, skips disabled jars and reports broken jars', () => {
    const root = tempDir()
    const gameDir = path.join(root, 'game')
    const mods = path.join(gameDir, 'mods')
    fs.mkdirSync(mods, { recursive: true })
    writeJar(path.join(mods, 'legacy.jar'), [
      { name: 'assets/old/lang/en_us.lang', data: '# comment\nitem.old=Old %s\n' },
      { name: 'assets/old/lang/zh_cn.lang', data: 'item.old=旧 %s\n' },
    ])
    fs.writeFileSync(path.join(mods, 'broken.jar'), 'not a zip file')
    writeJar(path.join(mods, 'off.jar.disabled'), [
      { name: 'fabric.mod.json', data: fabricMeta('off') },
      { name: 'assets/off/lang/en_us.json', data: JSON.stringify({ a: 'A' }) },
    ])
    fs.mkdirSync(path.join(mods, 'folder.jar'))

    const jars = listModJars(nodeFsPort(), gameDir)
    expect(jars.map((jar) => [jar.fileName, jar.enabled])).toEqual([
      ['broken.jar', true],
      ['legacy.jar', true],
      ['off.jar.disabled', false],
    ])
    const legacy = readModBundle(nodeFsPort(), path.join(mods, 'legacy.jar'))
    expect(legacy.namespaces[0]).toMatchObject({
      ns: 'old',
      en: { 'item.old': 'Old %s' },
      zh: { 'item.old': '旧 %s' },
      enFormat: 'lang',
      zhFormat: 'lang',
    })
    const broken = readModBundle(nodeFsPort(), path.join(mods, 'broken.jar'))
    expect(broken.error).toBeTruthy()
    expect(broken.namespaces).toEqual([])
    const disabled = readModBundle(nodeFsPort(), path.join(mods, 'off.jar.disabled'))
    expect(disabled.enabled).toBe(false)
    expect(disabled.error).toBeNull()
    expect(disabled.namespaces).toEqual([])
  })
})

describe('CFPA asset resolution', () => {
  it('maps verified Minecraft lines and loaders to release assets', () => {
    expect(resolveCfpaChoice('1.20.1', 'forge')).toMatchObject({
      key: '1.20',
      asset: 'Minecraft-Mod-Language-Modpack-1-20.zip',
      md5Asset: '1.20.md5',
      loader: 'base',
    })
    expect(resolveCfpaChoice('1.20.4', 'fabric')).toMatchObject({
      key: '1.20-fabric',
      asset: 'Minecraft-Mod-Language-Modpack-1-20-Fabric.zip',
      md5Asset: '1.20-fabric.md5',
      loader: 'fabric',
    })
    expect(resolveCfpaChoice('1.21.1', 'quilt')).toMatchObject({
      asset: 'Minecraft-Mod-Language-Modpack-1-21-Fabric.zip',
      md5Asset: '1.21-fabric.md5',
    })
    expect(resolveCfpaChoice('1.19.2', 'fabric')).toMatchObject({
      key: '1.19',
      asset: 'Minecraft-Mod-Language-Modpack-1-19.zip',
      md5Asset: '1.19.md5',
    })
    expect(resolveCfpaChoice('1.12.2', 'forge')).toBeNull()
    expect(resolveCfpaChoice('1.17.1', 'fabric')).toBeNull()
    expect(resolveCfpaChoice(null, 'forge')).toBeNull()
  })
})

describe('CFPA download, md5 verification and cache', () => {
  it('downloads on demand, verifies MD5, caches for 24h, refreshes and keeps the old pack on failures', async () => {
    const dataRoot = tempDir()
    const fsPort = nodeFsPort()
    const firstZip = cfpaZip({ example: { hello: '你好' } })
    const state = {
      md5Text: md5Hex(firstZip),
      zip: firstZip,
      calls: [] as string[],
    }
    const mirror = 'https://mirror.test/autobuild/'
    const baseOptions = {
      fs: fsPort,
      dataRoot,
      mcVersion: '1.20.1',
      loader: 'fabric',
      mirrorBaseUrl: mirror,
      checkIntervalMs: 24 * 60 * 60 * 1000,
    }

    const first = await resolveCfpa({
      ...baseOptions,
      now: 1_000,
      fetchImpl: fakeFetch(state),
    })
    expect(first.note).toBeNull()
    expect(first.meta?.md5).toBe(md5Hex(firstZip))
    expect(first.meta?.asset).toBe('Minecraft-Mod-Language-Modpack-1-20-Fabric.zip')
    expect(first.meta?.mcVersion).toBe('1.20.1')
    expect(first.index?.getNamespace('example')).toEqual({ hello: '你好' })
    expect(state.calls).toEqual([
      `${mirror}1.20-fabric.md5`,
      `${mirror}Minecraft-Mod-Language-Modpack-1-20-Fabric.zip`,
    ])
    const choice = resolveCfpaChoice('1.20.1', 'fabric')
    expect(choice).not.toBeNull()
    const paths = cfpaPaths(dataRoot, choice!)
    expect(fs.existsSync(paths.zipPath)).toBe(true)

    // Within 24h: cached, no network at all.
    const cached = await resolveCfpa({ ...baseOptions, now: 2_000, fetchImpl: fakeFetch(state) })
    expect(cached.meta?.md5).toBe(md5Hex(firstZip))
    expect(state.calls).toHaveLength(2)

    // After 24h the MD5 is re-checked; unchanged → only one request, no download.
    const unchanged = await resolveCfpa({
      ...baseOptions,
      now: 1_000 + 25 * 60 * 60 * 1000,
      fetchImpl: fakeFetch(state),
    })
    expect(unchanged.updateAvailable).toBe(false)
    expect(state.calls).toHaveLength(3)
    expect(state.calls[2]).toBe(`${mirror}1.20-fabric.md5`)
    expect(unchanged.meta?.fetchedAt).toBe(1_000)

    // New release: MD5 differs → download and swap, updateAvailable reported.
    const secondZip = cfpaZip({ example: { hello: '您好' }, other: { x: '叉' } })
    state.zip = secondZip
    state.md5Text = md5Hex(secondZip)
    const updated = await resolveCfpa({
      ...baseOptions,
      now: 1_000 + 50 * 60 * 60 * 1000,
      fetchImpl: fakeFetch(state),
    })
    expect(updated.updateAvailable).toBe(true)
    expect(updated.meta?.md5).toBe(md5Hex(secondZip))
    expect(updated.index?.namespaces).toEqual(['example', 'other'])
    expect(updated.index?.getNamespace('example')).toEqual({ hello: '您好' })
    expect(state.calls).toHaveLength(5)

    // Network failure: cached pack stays usable and the reason is reported.
    const failingState = {
      md5Text: md5Hex(secondZip),
      zip: secondZip,
      fail: true,
      calls: [] as string[],
    }
    const failed = await resolveCfpa({
      ...baseOptions,
      now: 1_000 + 80 * 60 * 60 * 1000,
      fetchImpl: fakeFetch(failingState),
    })
    expect(failed.meta?.md5).toBe(md5Hex(secondZip))
    expect(failed.index?.getNamespace('example')).toEqual({ hello: '您好' })
    expect(failed.note).toContain('CFPA')

    // MD5 mismatch on download: reject the new bytes, keep the old verified zip.
    const badZip = cfpaZip({ evil: { a: '坏' } })
    const mismatchState = {
      md5Text: md5Hex(badZip),
      zip: secondZip,
      calls: [] as string[],
    }
    const mismatch = await resolveCfpa({
      ...baseOptions,
      now: 1_000 + 100 * 60 * 60 * 1000,
      fetchImpl: fakeFetch(mismatchState),
    })
    expect(mismatch.note).toContain('MD5 校验失败')
    expect(mismatch.index?.getNamespace('example')).toEqual({ hello: '您好' })
    expect(mismatch.index?.getNamespace('evil')).toBeNull()
    const leftovers = fs.readdirSync(paths.dir).filter((name) => name.includes('.part'))
    expect(leftovers).toEqual([])
    expect(md5Hex(fs.readFileSync(paths.zipPath))).toBe(md5Hex(secondZip))
  })

  it('uses the cache offline and explains unsupported versions', async () => {
    const dataRoot = tempDir()
    const fsPort = nodeFsPort()
    const zip = cfpaZip({ ns: { k: '译' } })
    const state = { md5Text: md5Hex(zip), zip, calls: [] as string[] }
    const base = {
      fs: fsPort,
      dataRoot,
      mcVersion: '1.20.1',
      loader: 'forge',
      mirrorBaseUrl: 'https://mirror.test/autobuild/',
    }
    const before = await resolveCfpa({ ...base, now: 1_000, allowNetwork: false, fetchImpl: fakeFetch(state) })
    expect(before.meta).toBeNull()
    expect(before.note).toBeTruthy()
    expect(state.calls).toEqual([])

    await resolveCfpa({ ...base, now: 1_000, fetchImpl: fakeFetch(state) })
    const offline = await resolveCfpa({ ...base, now: 2_000, allowNetwork: false })
    expect(offline.meta?.md5).toBe(md5Hex(zip))
    expect(offline.index?.getNamespace('ns')).toEqual({ k: '译' })

    const unsupported = await resolveCfpa({
      ...base,
      mcVersion: '1.12.2',
      now: 2_000,
      allowNetwork: false,
    })
    expect(unsupported.meta).toBeNull()
    expect(unsupported.note).toContain('1.12.2')
  })

  it('indexes both JSON and legacy .lang zh_cn entries', () => {
    const root = tempDir()
    const file = path.join(root, 'cfpa.zip')
    const zip = createStoredZip([
      { name: 'assets/jsonmod/lang/zh_cn.json', data: Buffer.from(JSON.stringify({ a: '甲' })) },
      { name: 'assets/langmod/lang/zh_cn.lang', data: Buffer.from('b=乙\n') },
    ])
    fs.writeFileSync(file, zip)
    const index = CfpaIndex.open(nodeFsPort(), file)
    expect(index.namespaces).toEqual(['jsonmod', 'langmod'])
    expect(index.getNamespace('jsonmod')).toEqual({ a: '甲' })
    expect(index.getNamespace('langmod')).toEqual({ b: '乙' })
    expect(index.getNamespace('missing')).toBeNull()
  })
})
