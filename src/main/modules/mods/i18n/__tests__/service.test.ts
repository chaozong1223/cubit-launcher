import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { I18nFinished, I18nSettingsPatch } from '@shared/mods'
import type { ScopedLogger } from '../../../../kernel/logger'
import { readResourcePackOptions } from '../../../../core/launch/options'
import { nodeFsPort } from '../../../../core/ports'
import { ZipArchive } from '../../../../core/zip/reader'
import { createStoredZip } from '../../../../core/zip/writer'
import { md5Hex } from '../cfpa'
import { I18N_PACK_ID } from '../pack'
import { createMockProvider } from '../providers/mock'
import { I18nProviderError, type TranslationProvider } from '../providers/types'
import { createI18nService, type I18nService, type I18nServiceOptions } from '../service'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const logger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as unknown as ScopedLogger

const INSTANCE = '1.20.1'

interface Fixture {
  root: string
  mcRoot: string
  dataRoot: string
  gameDir: string
  modsDir: string
}

function versionJson(id: string): string {
  return JSON.stringify({
    id,
    type: 'release',
    mainClass: 'net.minecraft.client.main.Main',
    assets: id,
    assetIndex: { id, sha1: '0'.repeat(40), size: 0, totalSize: 0, url: 'https://example.invalid/assets.json' },
    downloads: { client: { sha1: '0'.repeat(40), size: 0, url: 'https://example.invalid/client.jar' } },
    libraries: [],
    arguments: { game: [], jvm: [] },
  })
}

function createFixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-i18n-svc-'))
  dirs.push(root)
  const mcRoot = path.join(root, 'mc')
  const dataRoot = path.join(root, 'data')
  const versionDir = path.join(mcRoot, 'versions', INSTANCE)
  fs.mkdirSync(versionDir, { recursive: true })
  fs.writeFileSync(path.join(versionDir, `${INSTANCE}.json`), versionJson(INSTANCE), 'utf8')
  fs.writeFileSync(path.join(versionDir, `${INSTANCE}.jar`), 'client')
  fs.writeFileSync(
    path.join(versionDir, 'instance.json'),
    JSON.stringify({
      schemaVersion: 1,
      id: INSTANCE,
      dirName: INSTANCE,
      name: 'I18n Test',
      mcVersion: '1.20.1',
      loader: { type: 'fabric', version: '0.15.0' },
      isolation: 'isolated',
      createdAt: 1,
    }),
    'utf8',
  )
  const modsDir = path.join(versionDir, 'mods')
  fs.mkdirSync(modsDir, { recursive: true })
  return { root, mcRoot, dataRoot, gameDir: versionDir, modsDir }
}

function writeFile(target: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, data)
}

function writeJar(target: string, entries: Array<{ name: string; data: string | Buffer }>): void {
  writeFile(
    target,
    createStoredZip(entries.map((entry) => ({ name: entry.name, data: Buffer.from(entry.data) }))),
  )
}

function addMod(
  fx: Fixture,
  fileName: string,
  modId: string,
  en: Record<string, string>,
  options: { zh?: Record<string, string>; namespace?: string; disabled?: boolean } = {},
): void {
  const ns = options.namespace ?? modId
  const entries: Array<{ name: string; data: string | Buffer }> = [
    {
      name: 'fabric.mod.json',
      data: JSON.stringify({ schemaVersion: 1, id: modId, name: `${modId} name`, version: '1.0.0' }),
    },
    { name: `assets/${ns}/lang/en_us.json`, data: JSON.stringify(en) },
  ]
  if (options.zh) {
    entries.push({ name: `assets/${ns}/lang/zh_cn.json`, data: JSON.stringify(options.zh) })
  }
  writeJar(path.join(fx.modsDir, fileName), entries)
}

function cfpaZip(namespaces: Record<string, Record<string, string>>): Buffer {
  const entries: Array<{ name: string; data: Buffer }> = [
    {
      name: 'pack.mcmeta',
      data: Buffer.from(JSON.stringify({ pack: { pack_format: 15, description: 'CFPA test' } })),
    },
  ]
  for (const [ns, map] of Object.entries(namespaces)) {
    entries.push({
      name: `assets/${ns}/lang/zh_cn.json`,
      data: Buffer.from(JSON.stringify(map)),
    })
  }
  return createStoredZip(entries)
}

interface CfpaState {
  md5Text: string
  zip: Buffer
  calls: string[]
}

function hermeticFetch(state: CfpaState): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input)
    state.calls.push(url)
    if (url.endsWith('.md5')) return new Response(state.md5Text, { status: 200 })
    return new Response(new Uint8Array(state.zip), { status: 200 })
  }) as unknown as typeof fetch
}

function makeService(
  fx: Fixture,
  options: {
    zip: Buffer
    providerFactory?: I18nServiceOptions['providerFactory']
    launchState?: { state: string }
    batchSize?: number
    now?: () => number
  },
): { service: I18nService; cfpa: CfpaState } {
  const cfpa: CfpaState = { md5Text: md5Hex(options.zip), zip: options.zip, calls: [] }
  const service = createI18nService({
    roots: { dataRoot: fx.dataRoot, mcRoot: fx.mcRoot },
    log: logger,
    fs: nodeFsPort(),
    cipher: null,
    now: options.now ?? (() => 1_700_000_000_000),
    fetchImpl: hermeticFetch(cfpa),
    ...(options.providerFactory ? { providerFactory: options.providerFactory } : {}),
    ...(options.launchState
      ? { launchStatus: () => options.launchState as { state: string } }
      : {}),
    cfpaBaseUrl: 'https://mirror.test/autobuild/',
    cfpaCheckIntervalMs: 24 * 60 * 60 * 1000,
    ...(options.batchSize ? { batchSize: options.batchSize } : {}),
  })
  return { service, cfpa }
}

function waitForFinished(
  service: I18nService,
  instanceId = INSTANCE,
  timeoutMs = 15_000,
): Promise<I18nFinished> {
  return new Promise((resolve, reject) => {
    let off: () => void = () => undefined
    const timer = setTimeout(() => {
      off()
      reject(new Error('i18n job timeout'))
    }, timeoutMs)
    off = service.onEvent('i18nFinished', (payload) => {
      const event = payload as I18nFinished
      if (event.instanceId !== instanceId) return
      clearTimeout(timer)
      off()
      resolve(event)
    })
  })
}

async function runJob(service: I18nService, instanceId = INSTANCE): Promise<I18nFinished> {
  const finished = waitForFinished(service, instanceId)
  const started = await service.i18nStart({ instanceId })
  expect(started.jobId).toBeTruthy()
  return finished
}

async function setSettings(service: I18nService, patch: I18nSettingsPatch): Promise<void> {
  await service.i18nUpdateSettings(patch)
}

function readPack(fx: Fixture): { archive: ZipArchive; zipPath: string; packPath: string } {
  const zipPath = path.join(fx.gameDir, 'resourcepacks', 'CubitAutoZhCn.zip')
  expect(fs.existsSync(zipPath)).toBe(true)
  const archive = ZipArchive.open(fs.readFileSync(zipPath))
  return { archive, zipPath, packPath: zipPath }
}

describe('I18nService end-to-end', () => {
  it('classifies builtin, community, partial, missing, disabled and broken mods without machine translation', async () => {
    const fx = createFixture()
    addMod(fx, 'a-builtin.jar', 'builtinmod', { x: 'X' }, { zh: { x: '甲' } })
    addMod(fx, 'b-community.jar', 'comm', { greeting: 'Hello', 'block.stone': 'Stone' })
    addMod(fx, 'c-partial.jar', 'part', { known: 'Known', unknown: 'Unknown %s' })
    addMod(fx, 'd-missing.jar', 'miss', { only: 'Only text' })
    addMod(fx, 'e-disabled.jar.disabled', 'offmod', { a: 'A' })
    writeFile(path.join(fx.modsDir, 'f-broken.jar'), 'not a zip')
    let providerCreated = 0
    const { service, cfpa } = makeService(fx, {
      zip: cfpaZip({
        comm: { greeting: '你好', 'block.stone': '石头' },
        part: { known: '已知' },
      }),
      providerFactory: () => {
        providerCreated += 1
        return null
      },
    })

    const finished = await runJob(service)
    expect(finished.ok).toBe(true)
    expect(finished.state).toBe('done')
    const report = finished.report
    expect(report).not.toBeNull()
    expect(providerCreated).toBe(0)
    expect(report?.counts).toEqual({
      mods: 6,
      builtin: 1,
      community: 1,
      communityMachine: 0,
      machine: 0,
      partial: 1,
      missing: 1,
      failed: 1,
      disabled: 1,
      communityKeys: 3,
      machineKeys: 0,
      failedKeys: 2,
    })
    const byFile = new Map((report?.mods ?? []).map((mod) => [mod.file, mod]))
    expect(byFile.get('a-builtin.jar')).toMatchObject({ status: 'builtin', totalKeys: 1 })
    expect(byFile.get('b-community.jar')).toMatchObject({
      status: 'community',
      communityKeys: 2,
      failedKeys: 0,
    })
    expect(byFile.get('c-partial.jar')).toMatchObject({
      status: 'partial',
      totalKeys: 2,
      communityKeys: 1,
      failedKeys: 1,
    })
    expect(byFile.get('c-partial.jar')?.reason).toContain('未翻译 1 条')
    expect(byFile.get('d-missing.jar')).toMatchObject({ status: 'missing', failedKeys: 1 })
    expect(byFile.get('d-missing.jar')?.reason).toContain('未开启联网翻译')
    expect(byFile.get('e-disabled.jar.disabled')).toMatchObject({ status: 'disabled' })
    expect(byFile.get('f-broken.jar')).toMatchObject({ status: 'failed' })
    expect(byFile.get('f-broken.jar')?.reason).toBeTruthy()

    const pack = readPack(fx)
    const names = pack.archive.entries.map((entry) => entry.name).sort()
    expect(names).toEqual([
      'LICENSE-CFPA.txt',
      'assets/comm/lang/zh_cn.json',
      'assets/part/lang/zh_cn.json',
      'cubit-i18n-report.json',
      'pack.mcmeta',
    ])
    const mcmeta = JSON.parse(pack.archive.read('pack.mcmeta').toString('utf8'))
    expect(mcmeta.pack.pack_format).toBe(15)
    expect(JSON.parse(pack.archive.read('assets/comm/lang/zh_cn.json').toString('utf8'))).toEqual({
      greeting: '你好',
      'block.stone': '石头',
    })
    expect(JSON.parse(pack.archive.read('assets/part/lang/zh_cn.json').toString('utf8'))).toEqual({
      known: '已知',
    })
    expect(pack.archive.read('LICENSE-CFPA.txt').toString('utf8')).toContain('CC BY-NC-SA 4.0')
    const embedded = JSON.parse(pack.archive.read('cubit-i18n-report.json').toString('utf8'))
    expect(embedded.counts.communityKeys).toBe(3)

    const options = readResourcePackOptions(nodeFsPort(), fx.gameDir)
    expect(options.language).toBe('zh_cn')
    expect(options.resourcePacks).toContain(I18N_PACK_ID)
    expect(report?.enabled).toBe(true)
    expect(report?.cfpa?.md5).toBe(md5Hex(cfpa.zip))

    const status = await service.i18nStatus({ instanceId: INSTANCE })
    expect(status.pack).toMatchObject({ exists: true, enabled: true, registered: true, language: 'zh_cn' })
    expect(status.report?.counts.communityKeys).toBe(3)
    expect(status.activeJob).toBeNull()
    expect(status.cacheEntries).toBe(0)

    const check = await service.i18nCheck({ instanceId: INSTANCE })
    expect(check.counts).toEqual({
      total: 6,
      builtin: 1,
      community: 1,
      needsMachine: 2,
      missing: 0,
      failed: 1,
      disabled: 1,
    })
    expect(check.cfpa).toMatchObject({ mcVersion: '1.20.1', md5: md5Hex(cfpa.zip), updateAvailable: false })
    expect(check.mods.find((mod) => mod.file === 'b-community.jar')?.status).toBe('community')
    expect(check.mods.find((mod) => mod.file === 'c-partial.jar')).toMatchObject({
      status: 'needs-machine',
      totalKeys: 2,
      communityKeys: 1,
    })
  })

  it('machine-translates uncovered keys, validates sentinels, caches successes and reuses the cache', async () => {
    const fx = createFixture()
    addMod(fx, 'mach.jar', 'mach', {
      'a.mana': 'Mana Crystal %s',
      'b.broken': 'Broken %d',
      'c.cached': 'Cached text',
    })
    const providerCalls: string[][] = []
    const providerFactory = (): TranslationProvider => {
      const inner = createMockProvider(
        (text) => {
          if (text.includes('Broken')) return '坏掉了'
          return text.replace(/[A-Za-z]+/g, '译')
        },
        { id: 'deepl', model: 'mock' },
      )
      return {
        id: 'deepl',
        model: 'mock',
        async translateBatch(texts: string[]): Promise<string[]> {
          providerCalls.push([...texts])
          return inner.translateBatch(texts)
        },
      }
    }
    const { service } = makeService(fx, { zip: cfpaZip({}), providerFactory })
    await setSettings(service, {
      allowOnlineTranslate: true,
      provider: 'deepl',
      deepLKey: 'unit-test-key',
    })

    const first = await runJob(service)
    expect(first.ok).toBe(true)
    const report = first.report
    expect(report).not.toBeNull()
    const mach = report?.mods.find((mod) => mod.file === 'mach.jar')
    expect(mach).toMatchObject({
      status: 'partial',
      totalKeys: 3,
      communityKeys: 0,
      machineKeys: 2,
      failedKeys: 1,
    })
    expect(mach?.machineTranslatedKeys).toEqual(['mach:a.mana', 'mach:c.cached'])
    expect(report?.machineFailures).toHaveLength(1)
    expect(report?.machineFailures[0]).toMatchObject({ mod: 'mach.jar', key: 'mach:b.broken' })
    // One batch of three + one retry for the rejected entry.
    expect(providerCalls.map((call) => call.length)).toEqual([3, 1])

    const pack = readPack(fx)
    const zh = JSON.parse(pack.archive.read('assets/mach/lang/zh_cn.json').toString('utf8')) as Record<string, string>
    expect(Object.keys(zh).sort()).toEqual(['a.mana', 'c.cached'])
    expect(zh['a.mana']).toContain('%s')
    expect(zh['a.mana']).toContain('魔力')
    expect(zh['a.mana']).not.toContain('Mana')
    expect(zh['c.cached']).toBe('译 译')
    expect(zh['b.broken']).toBeUndefined()
    expect(pack.archive.entry('LICENSE-CFPA.txt')).toBeNull()

    expect((await service.i18nStatus({ instanceId: INSTANCE })).cacheEntries).toBe(2)

    // Second run: cached entries are not sent to the provider again.
    providerCalls.length = 0
    const second = await runJob(service)
    expect(second.ok).toBe(true)
    const machAgain = second.report?.mods.find((mod) => mod.file === 'mach.jar')
    expect(machAgain).toMatchObject({ status: 'partial', machineKeys: 2, failedKeys: 1 })
    expect(providerCalls.map((call) => call.length)).toEqual([1, 1])
    const sentText = providerCalls.flat().join(' ')
    expect(sentText).not.toContain('Crystal')
    expect(sentText).not.toContain('Cached')

    const cleared = await service.i18nClearCache()
    expect(cleared).toEqual({ cleared: 2 })
    expect((await service.i18nStatus({ instanceId: INSTANCE })).cacheEntries).toBe(0)
  })

  it('fails the whole job without touching the previous pack or options when the provider rejects auth', async () => {
    const fx = createFixture()
    addMod(fx, 'keep.jar', 'keep', { k: 'Keep' })
    const { service } = makeService(fx, {
      zip: cfpaZip({ keep: { k: '保留' } }),
      providerFactory: () => ({
        id: 'deepl',
        model: 'mock',
        async translateBatch(): Promise<string[]> {
          throw new I18nProviderError('MODS.I18N_AUTH_FAILED', 'DeepL API Key 无效')
        },
      }),
    })
    const first = await runJob(service)
    expect(first.ok).toBe(true)
    const packBefore = fs.readFileSync(path.join(fx.gameDir, 'resourcepacks', 'CubitAutoZhCn.zip'))
    const optionsBefore = fs.readFileSync(path.join(fx.gameDir, 'options.txt'), 'utf8')

    addMod(fx, 'new.jar', 'newmod', { n: 'New text' })
    await setSettings(service, { allowOnlineTranslate: true, deepLKey: 'bad-key' })
    const failed = await runJob(service)
    expect(failed.ok).toBe(false)
    expect(failed.state).toBe('failed')
    expect(failed.error?.code).toBe('MODS.I18N_AUTH_FAILED')
    expect(failed.report).toBeNull()

    expect(fs.readFileSync(path.join(fx.gameDir, 'resourcepacks', 'CubitAutoZhCn.zip'))).toEqual(packBefore)
    expect(fs.readFileSync(path.join(fx.gameDir, 'options.txt'), 'utf8')).toBe(optionsBefore)
    const status = await service.i18nStatus({ instanceId: INSTANCE })
    expect(status.pack?.enabled).toBe(true)
    expect(status.report?.mods.some((mod) => mod.file === 'new.jar')).toBe(false)
  })

  it('generates the pack while the instance runs but skips options.txt; undo refuses while running', async () => {
    const fx = createFixture()
    addMod(fx, 'run.jar', 'run', { k: 'Run' })
    const launchState = { state: 'running' }
    const { service } = makeService(fx, {
      zip: cfpaZip({ run: { k: '运行' } }),
      launchState,
    })

    const whileRunning = await runJob(service)
    expect(whileRunning.ok).toBe(true)
    expect(whileRunning.report?.enabled).toBe(false)
    expect(whileRunning.report?.warnings.some((warning) => warning.includes('实例正在运行'))).toBe(true)
    expect(fs.existsSync(path.join(fx.gameDir, 'resourcepacks', 'CubitAutoZhCn.zip'))).toBe(true)
    expect(fs.existsSync(path.join(fx.gameDir, 'options.txt'))).toBe(false)
    await expect(service.i18nRemovePack({ instanceId: INSTANCE })).rejects.toMatchObject({
      code: 'MODS.I18N_INSTANCE_RUNNING',
    })

    launchState.state = 'exited'
    const afterExit = await runJob(service)
    expect(afterExit.ok).toBe(true)
    expect(afterExit.report?.enabled).toBe(true)
    const optionsAfter = readResourcePackOptions(nodeFsPort(), fx.gameDir)
    expect(optionsAfter.language).toBe('zh_cn')
    expect(optionsAfter.resourcePacks).toContain(I18N_PACK_ID)
    expect((await service.i18nStatus({ instanceId: INSTANCE })).pack?.enabled).toBe(true)

    const removed = await service.i18nRemovePack({ instanceId: INSTANCE })
    expect(removed.ok).toBe(true)
    expect(removed.restoredLanguage).toBeNull()
    const optionsRemoved = readResourcePackOptions(nodeFsPort(), fx.gameDir)
    expect(optionsRemoved.language).toBeNull()
    expect(optionsRemoved.resourcePacks).not.toContain(I18N_PACK_ID)
    const status = await service.i18nStatus({ instanceId: INSTANCE })
    expect(status.pack?.registered).toBe(false)
    expect(status.pack?.enabled).toBe(false)
    expect(status.report?.enabled).toBe(false)
  })

  it('cancellation keeps validated cache entries and never writes a pack or options', async () => {
    const fx = createFixture()
    addMod(fx, 'cancel.jar', 'cancelmod', { k1: 'Alpha', k2: 'Beta' })
    let activeJobId = ''
    let serviceRef: I18nService | null = null
    const calls: string[][] = []
    const providerFactory: I18nServiceOptions['providerFactory'] = () => {
      const inner = createMockProvider((text) => text.replace(/[A-Za-z]+/g, '译'), {
        id: 'deepl',
        model: 'mock',
      })
      return {
        id: 'deepl',
        model: 'mock',
        async translateBatch(texts: string[]): Promise<string[]> {
          calls.push([...texts])
          const out = await inner.translateBatch(texts)
          if (calls.length === 2 && serviceRef && activeJobId) {
            serviceRef.i18nCancel({ jobId: activeJobId })
          }
          return out
        },
      }
    }
    const made = makeService(fx, { zip: cfpaZip({}), providerFactory, batchSize: 1 })
    const service = made.service
    serviceRef = service
    await setSettings(service, { allowOnlineTranslate: true, deepLKey: 'k' })

    const finished = waitForFinished(service)
    const started = await service.i18nStart({ instanceId: INSTANCE })
    activeJobId = started.jobId
    const event = await finished
    expect(event.state).toBe('cancelled')
    expect(event.report).toBeNull()
    expect(event.ok).toBe(false)
    expect(fs.existsSync(path.join(fx.gameDir, 'resourcepacks', 'CubitAutoZhCn.zip'))).toBe(false)
    expect(fs.existsSync(path.join(fx.gameDir, 'options.txt'))).toBe(false)
    const status = await service.i18nStatus({ instanceId: INSTANCE })
    expect(status.cacheEntries).toBeGreaterThanOrEqual(1)
    expect(status.activeJob).toBeNull()
    expect(status.pack?.exists).toBe(false)
  })
})
