import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AppError } from '@shared/errors'
import type {
  I18nCheckResult,
  I18nModReport,
  I18nModStatus,
  I18nProvider,
  I18nReport,
  I18nSettings,
  I18nSettingsPatch,
  I18nStatus,
  ModsI18nService,
} from '@shared/mods'
import { JobRegistry, type JobContext, type JobOutcome } from '../../../core/job/kernel'
import { defaultInstanceSettings, gameDirectory, readInstanceSettings } from '../../../core/instance/settings'
import { scanInstances, type ScannedInstance } from '../../../core/instance/scan'
import type { ScopedLogger } from '../../../kernel/logger'
import { applyI18nResourcePack, readResourcePackOptions, restoreI18nResourcePack } from '../../../core/launch/options'
import { nodeFsPort, type FsPort } from '../../../core/ports'
import type { ModuleRoots } from '../../_context'
import { requireMcRoot } from '../../_context'
import { listModJars, readModBundle, type ModBundle, type ModNamespaceLang } from './archive'
import { TranslationCache, translationCacheKey } from './cache'
import { CfpaIndex, resolveCfpa, resolveCfpaChoice } from './cfpa'
import { buildGlossary, loadGlossary, saveGlossary, type GlossaryPair } from './glossary'
import { protectText, restoreAndValidate } from './guard'
import { I18N_PACK_FILE, I18N_PACK_ID, buildResourcePack, writeResourcePack, type PackNamespaceOutput } from './pack'
import { resourcePackFormat } from './packFormat'
import { createDeepLProvider } from './providers/deepL'
import { createOllamaProvider } from './providers/ollama'
import { I18nProviderError, type TranslationProvider } from './providers/types'
import { I18nSettingsStore, type I18nCipher } from './settings'

/**
 * Automatic localization orchestrator.
 *
 * Per enabled mod jar the priority is: built-in zh_cn (skip) → CFPA community
 * translation (key intersection with local en_us) → optional machine
 * translation for the remaining keys (only when allowOnlineTranslate is on and
 * a provider is configured) → otherwise the key stays untranslated and the
 * game falls back to English. Nothing here modifies a mod jar; the result is a
 * separate resource pack plus a minimal options.txt update.
 */

export interface ResolvedI18nInstance {
  instanceId: string
  gameDir: string
  mcVersion: string
  loader: string
}

export interface I18nServiceOptions {
  roots: ModuleRoots
  log: ScopedLogger
  fs?: FsPort
  cipher?: I18nCipher | null
  now?: () => number
  fetchImpl?: typeof fetch
  /** Test seam: overrides provider creation; null means machine unavailable. */
  providerFactory?: (input: {
    provider: I18nProvider
    apiKey: string | null
    model: string
    deepLModel: string
    ollamaBaseUrl: string
  }) => TranslationProvider | null
  /** Launch state lookup; anything other than an active state means not running. */
  launchStatus?: (instanceId: string) => { state: string } | null
  /** CFPA release base URL override (tests or a mirror). */
  cfpaBaseUrl?: string
  cfpaCheckIntervalMs?: number
  /** Texts per provider call (default 20). */
  batchSize?: number
}

const ACTIVE_LAUNCH_STATES = new Set(['precheck', 'java', 'args', 'spawning', 'running'])

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function safeReportId(instanceId: string): string {
  return instanceId.replace(/[^A-Za-z0-9._-]/g, '_')
}

function isFatalProviderError(error: unknown): error is I18nProviderError {
  return (
    error instanceof I18nProviderError ||
    (error instanceof AppError && error.code.startsWith('MODS.I18N_'))
  )
}

interface ModOutcome {
  report: I18nModReport
  packNamespaces: PackNamespaceOutput[]
}

export class I18nService implements ModsI18nService {
  private readonly fs: FsPort
  private readonly now: () => number
  private readonly store: I18nSettingsStore
  private readonly cache: TranslationCache
  private readonly jobs = new JobRegistry<I18nReport>()
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>()
  private readonly activeJobs = new Map<string, string>()
  private readonly batchSize: number

  constructor(private readonly options: I18nServiceOptions) {
    this.fs = options.fs ?? nodeFsPort()
    this.now = options.now ?? Date.now
    this.batchSize = Math.max(1, options.batchSize ?? 20)
    this.store = new I18nSettingsStore({
      dataRoot: options.roots.dataRoot,
      fs: this.fs,
      cipher: options.cipher ?? null,
    })
    this.store.load()
    this.cache = new TranslationCache(this.fs, this.i18nDir('cache'))
    this.cache.load()
    this.wireJobEvents()
  }

  private i18nDir(...parts: string[]): string {
    return path.join(this.options.roots.dataRoot, 'modules', 'mods', 'i18n', ...parts)
  }

  private reportFile(instanceId: string): string {
    return this.i18nDir('reports', `${safeReportId(instanceId)}.json`)
  }

  private wireJobEvents(): void {
    this.jobs.onProgress((progress, job) => {
      this.emit('i18nProgress', { ...progress, instanceId: job.meta.instanceId ?? '' })
    })
    this.jobs.onFinished((outcome: JobOutcome<I18nReport>, job: JobContext) => {
      const instanceId = job.meta.instanceId ?? ''
      if (this.activeJobs.get(instanceId) === outcome.jobId) this.activeJobs.delete(instanceId)
      this.emit('i18nFinished', {
        jobId: outcome.jobId,
        state: outcome.state,
        ok: outcome.ok,
        error: outcome.error,
        durationMs: outcome.durationMs,
        instanceId,
        report: outcome.result ?? null,
      })
    })
  }

  onEvent(event: string, listener: (payload: unknown) => void): () => void {
    let listeners = this.listeners.get(event)
    if (!listeners) {
      listeners = new Set()
      this.listeners.set(event, listeners)
    }
    listeners.add(listener)
    return () => {
      listeners?.delete(listener)
    }
  }

  private emit(event: string, payload: unknown): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) {
      try {
        listener(payload)
      } catch {
        // A UI observer must never fail a localization job.
      }
    }
  }

  private mcRoot(): string {
    return requireMcRoot(this.options.roots)
  }

  private resolve(instanceId: string): ResolvedI18nInstance {
    const mcRoot = this.mcRoot()
    const fs = this.fs
    const instance = scanInstances(fs, mcRoot).find(
      (item) => item.id === instanceId || item.dirName === instanceId,
    )
    if (!instance) {
      throw new AppError('MODS.INSTANCE_NOT_FOUND', `找不到实例: ${instanceId}`, {
        details: { instanceId },
      })
    }
    const settings = readInstanceSettings(fs, instance.dir).settings
    const effective =
      settings ??
      defaultInstanceSettings({
        dirName: instance.dirName,
        id: instance.id,
        mcVersion: instance.mcVersion,
        loader: instance.loader,
      })
    return {
      instanceId: instance.dirName,
      gameDir: gameDirectory(mcRoot, instance.dirName, instance.isolation),
      mcVersion: effective.mcVersion ?? instance.mcVersion ?? '',
      loader: effective.loader?.type ?? instance.loader?.type ?? 'unknown',
    }
  }

  private isRunning(instanceId: string): boolean {
    try {
      const status = this.options.launchStatus?.(instanceId) ?? null
      return Boolean(status && ACTIVE_LAUNCH_STATES.has(status.state))
    } catch {
      return false
    }
  }

  private readReport(instanceId: string): I18nReport | null {
    const file = this.reportFile(instanceId)
    try {
      if (!this.fs.exists(file)) return null
      const parsed = JSON.parse(this.fs.readText(file)) as I18nReport
      if (!parsed || typeof parsed !== 'object' || typeof parsed.instanceId !== 'string') return null
      return parsed
    } catch {
      return null
    }
  }

  private writeReport(instanceId: string, report: I18nReport): void {
    this.fs.writeTextAtomic(this.reportFile(instanceId), `${JSON.stringify(report, null, 2)}\n`)
  }

  // ---------- settings ----------

  i18nSettings(): I18nSettings {
    return this.store.view()
  }

  async i18nUpdateSettings(patch: I18nSettingsPatch): Promise<I18nSettings> {
    const next = this.store.update(patch)
    this.options.log.info('i18n settings updated', {
      autoCheck: next.autoCheck,
      allowOnlineTranslate: next.allowOnlineTranslate,
      provider: next.provider,
      deepLKeyConfigured: next.deepLKeyConfigured,
    })
    return next
  }

  // ---------- status / check ----------

  async i18nStatus(input: { instanceId: string }): Promise<I18nStatus> {
    const resolved = this.resolve(input.instanceId)
    const report = this.readReport(resolved.instanceId)
    const options = readResourcePackOptions(this.fs, resolved.gameDir)
    const packPath = path.join(resolved.gameDir, 'resourcepacks', I18N_PACK_FILE)
    const registered = options.resourcePacks.includes(I18N_PACK_ID)
    const jobId = this.activeJobs.get(resolved.instanceId)
    const activeJob = jobId ? this.jobs.status(jobId) : null
    return {
      settings: this.store.view(),
      cacheEntries: this.cache.size(),
      report,
      pack: {
        path: packPath,
        exists: this.fs.exists(packPath),
        enabled: registered && options.language === 'zh_cn',
        language: options.language,
        registered,
      },
      instanceRunning: this.isRunning(resolved.instanceId),
      activeJob,
    }
  }

  async i18nCheck(input: { instanceId: string }): Promise<I18nCheckResult> {
    const resolved = this.resolve(input.instanceId)
    const settings = this.store.view()
    const cfpaRes = await resolveCfpa({
      fs: this.fs,
      dataRoot: this.options.roots.dataRoot,
      mcVersion: resolved.mcVersion,
      loader: resolved.loader,
      now: this.now(),
      fetchImpl: this.options.fetchImpl,
      allowNetwork: settings.autoCheck,
      checkIntervalMs: this.options.cfpaCheckIntervalMs,
      mirrorBaseUrl: this.options.cfpaBaseUrl,
    })
    const cfpaIndex = cfpaRes.index
    const mods: I18nCheckResult['mods'] = []
    for (const jar of listModJars(this.fs, resolved.gameDir)) {
      if (!jar.enabled) {
        mods.push({
          file: jar.fileName,
          modId: null,
          modName: null,
          status: 'disabled',
          namespaces: [],
          totalKeys: 0,
          communityKeys: 0,
          reason: '已禁用，跳过',
        })
        continue
      }
      const bundle = readModBundle(this.fs, jar.path, { fileName: jar.fileName, enabled: true })
      if (bundle.error) {
        mods.push({
          file: bundle.file,
          modId: bundle.modId,
          modName: bundle.modName,
          status: 'failed',
          namespaces: [],
          totalKeys: 0,
          communityKeys: 0,
          reason: bundle.error,
        })
        continue
      }
      const namespaces = bundle.namespaces
      const enNamespaces = namespaces.filter((ns) => Object.keys(ns.en).length > 0)
      const totalKeys = enNamespaces.reduce((sum, ns) => sum + Object.keys(ns.en).length, 0)
      const builtin = namespaces.some((ns) => Object.keys(ns.zh).length > 0)
      let communityKeys = 0
      if (!builtin) {
        for (const ns of enNamespaces) {
          const zh = cfpaIndex?.getNamespace(ns.ns) ?? null
          if (!zh) continue
          for (const key of Object.keys(ns.en)) {
            if (typeof zh[key] === 'string' && zh[key].length > 0) communityKeys += 1
          }
        }
      }
      let status: I18nCheckResult['mods'][number]['status']
      let reason: string | null = null
      if (builtin) status = 'builtin'
      else if (totalKeys === 0) {
        status = 'missing'
        reason = '未找到 en_us 语言文件（无文本可翻译）'
      } else if (communityKeys === totalKeys) status = 'community'
      else if (communityKeys > 0) {
        status = 'needs-machine'
        reason = `社区覆盖 ${communityKeys}/${totalKeys}，其余 ${totalKeys - communityKeys} 条需要机翻或暂缺`
      } else {
        status = 'needs-machine'
        reason = cfpaIndex
          ? 'CFPA 社区包未覆盖此模组的命名空间，全部需要机翻或暂缺'
          : '暂无可用 CFPA 社区包，全部需要机翻或暂缺'
      }
      mods.push({
        file: bundle.file,
        modId: bundle.modId,
        modName: bundle.modName,
        status,
        namespaces: namespaces.map((ns) => ns.ns),
        totalKeys,
        communityKeys,
        reason,
      })
    }
    const counts = {
      total: mods.length,
      builtin: mods.filter((mod) => mod.status === 'builtin').length,
      community: mods.filter((mod) => mod.status === 'community').length,
      needsMachine: mods.filter((mod) => mod.status === 'needs-machine').length,
      missing: mods.filter((mod) => mod.status === 'missing').length,
      failed: mods.filter((mod) => mod.status === 'failed').length,
      disabled: mods.filter((mod) => mod.status === 'disabled').length,
    }
    return {
      instanceId: resolved.instanceId,
      gameDir: resolved.gameDir,
      checkedAt: this.now(),
      cfpa: cfpaRes.meta
        ? {
            mcVersion: cfpaRes.meta.mcVersion,
            asset: cfpaRes.meta.asset,
            md5: cfpaRes.meta.md5,
            fetchedAt: cfpaRes.meta.fetchedAt,
            updateAvailable: cfpaRes.updateAvailable,
          }
        : null,
      cfpaNote: cfpaRes.note,
      mods: mods.sort((a, b) => a.file.localeCompare(b.file)),
      counts,
    }
  }

  // ---------- job ----------

  async i18nStart(input: { instanceId: string }): Promise<{ jobId: string; instanceId: string }> {
    const resolved = this.resolve(input.instanceId)
    const existing = this.activeJobs.get(resolved.instanceId)
    if (existing) {
      const status = this.jobs.status(existing)
      if (status && !['done', 'failed', 'cancelled'].includes(status.state)) {
        throw new AppError('MODS.I18N_BUSY', '这个实例已有一个自动汉化任务正在运行', {
          details: { jobId: existing },
        })
      }
      this.activeJobs.delete(resolved.instanceId)
    }
    const jobId = randomUUID()
    this.activeJobs.set(resolved.instanceId, jobId)
    this.jobs.start(
      { id: jobId, stage: 'prepare', total: 0, meta: { instanceId: resolved.instanceId }, now: this.now },
      async (job) => this.runJob(job, resolved),
      {
        failureCode: 'MODS.I18N_FAILED',
        onError: (error) => {
          this.options.log.warn('i18n job failed', {
            jobId,
            instanceId: resolved.instanceId,
            code: error instanceof AppError ? error.code : undefined,
            message: messageOf(error),
          })
        },
      },
    )
    return { jobId, instanceId: resolved.instanceId }
  }

  i18nCancel(input: { jobId: string }): { cancelled: boolean } {
    return { cancelled: this.jobs.cancel(input.jobId) }
  }

  async i18nClearCache(): Promise<{ cleared: number }> {
    const cleared = this.cache.clear()
    return { cleared }
  }

  async i18nRemovePack(input: {
    instanceId: string
  }): Promise<{ ok: boolean; restoredLanguage: string | null; changed: boolean }> {
    const resolved = this.resolve(input.instanceId)
    if (this.isRunning(resolved.instanceId)) {
      throw new AppError('MODS.I18N_INSTANCE_RUNNING', '实例正在运行，请先关闭游戏再恢复语言设置', {
        retryable: true,
      })
    }
    const result = restoreI18nResourcePack(this.fs, resolved.gameDir, { packId: I18N_PACK_ID })
    const report = this.readReport(resolved.instanceId)
    if (report) {
      this.writeReport(resolved.instanceId, {
        ...report,
        enabled: false,
        language: result.restoredLanguage,
      })
    }
    return { ok: true, restoredLanguage: result.restoredLanguage, changed: result.changed }
  }

  private createProvider(settings: I18nSettings): TranslationProvider | null {
    if (this.options.providerFactory) {
      return this.options.providerFactory({
        provider: settings.provider,
        apiKey: this.store.apiKeyValue(),
        model: settings.provider === 'deepl' ? settings.deepLModel : settings.ollamaModel,
        deepLModel: settings.deepLModel,
        ollamaBaseUrl: settings.ollamaBaseUrl,
      })
    }
    if (settings.provider === 'deepl') {
      const key = this.store.apiKeyValue()
      if (!key) return null
      return createDeepLProvider({
        apiKey: key,
        model: settings.deepLModel,
        fetchImpl: this.options.fetchImpl,
      })
    }
    return createOllamaProvider({
      baseUrl: settings.ollamaBaseUrl,
      model: settings.ollamaModel,
      fetchImpl: this.options.fetchImpl,
    })
  }

  private async runJob(job: JobContext, resolved: ResolvedI18nInstance): Promise<I18nReport> {
    try {
      return await this.executeJob(job, resolved)
    } finally {
      // Validated translations from completed batches survive cancellation and
      // provider failures; half-written packs/options never do.
      try {
        this.cache.flush()
      } catch (error) {
        this.options.log.warn('i18n cache flush failed', { message: messageOf(error) })
      }
    }
  }

  private async executeJob(job: JobContext, resolved: ResolvedI18nInstance): Promise<I18nReport> {
    const fs = this.fs
    const warnings: string[] = []
    const settings = this.store.view()

    job.setStage('scan')
    job.setMessage('读取模组列表…')
    const jars = listModJars(fs, resolved.gameDir)

    job.setStage('cfpa')
    job.setMessage('准备 CFPA 社区汉化包…')
    const cfpaRes = await resolveCfpa({
      fs,
      dataRoot: this.options.roots.dataRoot,
      mcVersion: resolved.mcVersion,
      loader: resolved.loader,
      now: this.now(),
      fetchImpl: this.options.fetchImpl,
      allowNetwork: true,
      checkIntervalMs: this.options.cfpaCheckIntervalMs,
      mirrorBaseUrl: this.options.cfpaBaseUrl,
    })
    if (cfpaRes.note) warnings.push(cfpaRes.note)
    const cfpaIndex: CfpaIndex | null = cfpaRes.index

    let provider: TranslationProvider | null = null
    if (settings.allowOnlineTranslate) {
      try {
        provider = this.createProvider(settings)
      } catch (error) {
        warnings.push(`翻译服务不可用：${messageOf(error)}`)
        provider = null
      }
      if (!provider) {
        warnings.push(
          settings.provider === 'deepl'
            ? '已开启联网翻译，但未配置 DeepL API Key：本次只输出社区译文'
            : '已开启联网翻译，但 Ollama 配置不可用：本次只输出社区译文',
        )
      }
    }

    job.throwIfCancelled()
    const bundles = jars.map((jar) => ({
      jar,
      bundle: readModBundle(fs, jar.path, { fileName: jar.fileName, enabled: jar.enabled }),
    }))

    // Build the glossary from aligned local en_us ↔ CFPA zh_cn entries.
    const pairs: GlossaryPair[] = []
    for (const { bundle } of bundles) {
      if (!bundle.enabled || bundle.error) continue
      for (const ns of bundle.namespaces) {
        const zh = cfpaIndex?.getNamespace(ns.ns) ?? null
        if (!zh) continue
        for (const [key, enValue] of Object.entries(ns.en)) {
          const zhValue = zh[key]
          if (typeof zhValue === 'string' && zhValue.length > 0) {
            pairs.push({ key, en: enValue, zh: zhValue })
          }
        }
      }
    }
    const glossaryFile = this.i18nDir('glossary.json')
    const previousGlossary = loadGlossary(fs, glossaryFile)
    const glossary = buildGlossary(pairs)
    if (!previousGlossary || previousGlossary.version !== glossary.version) {
      saveGlossary(fs, glossaryFile, glossary)
    }

    const enabledCount = bundles.filter((item) => item.bundle.enabled).length
    job.setStage('translate')
    job.update({ total: enabledCount, done: 0, message: `处理 ${enabledCount} 个已启用模组…` })

    const modReports: I18nModReport[] = []
    const machineFailures: I18nReport['machineFailures'] = []
    const packNamespaces: PackNamespaceOutput[] = []
    let communityKeysTotal = 0
    let machineKeysTotal = 0
    let failedKeysTotal = 0

    for (const { bundle } of bundles) {
      if (!bundle.enabled) {
        modReports.push({
          file: bundle.file,
          modId: bundle.modId,
          modName: bundle.modName,
          status: 'disabled',
          namespaces: bundle.namespaces.map((ns) => ns.ns),
          totalKeys: 0,
          communityKeys: 0,
          machineKeys: 0,
          failedKeys: 0,
          machineTranslatedKeys: [],
          reason: '已禁用，跳过',
        })
        continue
      }
      if (bundle.error) {
        modReports.push({
          file: bundle.file,
          modId: bundle.modId,
          modName: bundle.modName,
          status: 'failed',
          namespaces: [],
          totalKeys: 0,
          communityKeys: 0,
          machineKeys: 0,
          failedKeys: 0,
          machineTranslatedKeys: [],
          reason: bundle.error,
        })
        continue
      }
      job.throwIfCancelled()
      job.setCurrent(bundle.file)
      job.setMessage(`处理 ${bundle.file}`)
      const outcome = await this.processBundle({
        job,
        bundle,
        cfpaIndex,
        provider,
        glossary: glossary.entries,
        glossaryVersion: glossary.version,
        settings,
        machineFailures,
      })
      modReports.push(outcome.report)
      for (const ns of outcome.packNamespaces) {
        if (Object.keys(ns.entries).length > 0) packNamespaces.push(ns)
      }
      communityKeysTotal += outcome.report.communityKeys
      machineKeysTotal += outcome.report.machineKeys
      failedKeysTotal += outcome.report.failedKeys
      job.update({ done: job.done + 1 })
    }

    job.throwIfCancelled()
    job.setCurrent(null)
    const sortedMods = modReports.sort((a, b) => a.file.localeCompare(b.file))
    const counts: I18nReport['counts'] = {
      mods: sortedMods.length,
      builtin: sortedMods.filter((mod) => mod.status === 'builtin').length,
      community: sortedMods.filter((mod) => mod.status === 'community').length,
      communityMachine: sortedMods.filter((mod) => mod.status === 'community-machine').length,
      machine: sortedMods.filter((mod) => mod.status === 'machine').length,
      partial: sortedMods.filter((mod) => mod.status === 'partial').length,
      missing: sortedMods.filter((mod) => mod.status === 'missing').length,
      failed: sortedMods.filter((mod) => mod.status === 'failed').length,
      disabled: sortedMods.filter((mod) => mod.status === 'disabled').length,
      communityKeys: communityKeysTotal,
      machineKeys: machineKeysTotal,
      failedKeys: failedKeysTotal,
    }
    const includeCfpa = communityKeysTotal > 0
    const generatedAt = this.now()
    const packPath = path.join(resolved.gameDir, 'resourcepacks', I18N_PACK_FILE)
    const running = this.isRunning(resolved.instanceId)
    const nonEmptyNamespaces = packNamespaces.filter(
      (ns) => Object.keys(ns.entries).length > 0,
    )

    if (nonEmptyNamespaces.length === 0) {
      warnings.push('没有可写入资源包的译文；未生成新资源包，旧资源包与 options.txt 保持不变。')
      const emptyReport: I18nReport = {
        instanceId: resolved.instanceId,
        generatedAt,
        gameDir: resolved.gameDir,
        packPath: null,
        packFormat: null,
        enabled: false,
        language: null,
        cfpa: cfpaRes.meta,
        counts,
        mods: sortedMods,
        machineFailures,
        warnings,
        license: null,
        licenseUrl: null,
        sourceUrl: null,
      }
      this.writeReport(resolved.instanceId, emptyReport)
      job.setStage('done')
      job.setMessage('没有可写入资源包的译文')
      return emptyReport
    }

    const formatInfo = resourcePackFormat(resolved.mcVersion)
    if (!formatInfo) {
      throw new AppError(
        'MODS.I18N_PACK_FORMAT',
        `无法为 Minecraft ${resolved.mcVersion || '未知版本'} 生成资源包（未知的 pack_format）`,
      )
    }
    const runNote = '实例正在运行：已生成资源包，但未写入 options.txt；关闭游戏后重新点「一键汉化」即可启用。'
    if (running) warnings.push(runNote)

    const report: I18nReport = {
      instanceId: resolved.instanceId,
      generatedAt,
      gameDir: resolved.gameDir,
      packPath,
      packFormat: formatInfo.packFormat,
      enabled: !running,
      language: running ? null : 'zh_cn',
      cfpa: cfpaRes.meta,
      counts,
      mods: sortedMods,
      machineFailures,
      warnings,
      license: includeCfpa ? cfpaRes.meta?.license ?? 'CC BY-NC-SA 4.0' : null,
      licenseUrl: includeCfpa ? cfpaRes.meta?.licenseUrl ?? null : null,
      sourceUrl: includeCfpa ? cfpaRes.meta?.sourceUrl ?? null : null,
    }

    job.setStage('pack')
    job.setMessage('生成资源包…')
    const built = buildResourcePack({
      mcVersion: resolved.mcVersion,
      namespaces: nonEmptyNamespaces,
      report,
      includeCfpa,
      now: new Date(generatedAt),
    })
    writeResourcePack(fs, resolved.gameDir, built.buffer)

    if (!running) {
      try {
        applyI18nResourcePack(fs, resolved.gameDir, {
          packId: I18N_PACK_ID,
          language: 'zh_cn',
        })
      } catch (error) {
        report.enabled = false
        report.language = null
        report.warnings.push(`写入 options.txt 失败：${messageOf(error)}`)
      }
    }
    this.writeReport(resolved.instanceId, report)
    job.setStage('done')
    job.setMessage(running ? '已生成资源包（实例运行中，未启用）' : '自动汉化已完成')
    return report
  }

  private async processBundle(input: {
    job: JobContext
    bundle: ModBundle
    cfpaIndex: CfpaIndex | null
    provider: TranslationProvider | null
    glossary: Record<string, string>
    glossaryVersion: string
    settings: I18nSettings
    machineFailures: I18nReport['machineFailures']
  }): Promise<ModOutcome> {
    const { job, bundle, cfpaIndex, provider, glossary, glossaryVersion, settings, machineFailures } = input
    const namespaces: ModNamespaceLang[] = bundle.namespaces
    const enNamespaces = namespaces.filter((ns) => Object.keys(ns.en).length > 0)
    const totalKeys = enNamespaces.reduce((sum, ns) => sum + Object.keys(ns.en).length, 0)
    const builtin = namespaces.some((ns) => Object.keys(ns.zh).length > 0)
    const nsNames = namespaces.map((ns) => ns.ns)
    if (builtin) {
      return {
        report: {
          file: bundle.file,
          modId: bundle.modId,
          modName: bundle.modName,
          status: 'builtin',
          namespaces: nsNames,
          totalKeys,
          communityKeys: 0,
          machineKeys: 0,
          failedKeys: 0,
          machineTranslatedKeys: [],
          reason: null,
        },
        packNamespaces: [],
      }
    }
    if (totalKeys === 0) {
      return {
        report: {
          file: bundle.file,
          modId: bundle.modId,
          modName: bundle.modName,
          status: 'missing',
          namespaces: nsNames,
          totalKeys: 0,
          communityKeys: 0,
          machineKeys: 0,
          failedKeys: 0,
          machineTranslatedKeys: [],
          reason: '未找到 en_us 语言文件（无文本可翻译）',
        },
        packNamespaces: [],
      }
    }

    let communityKeys = 0
    let machineKeys = 0
    let failedAttempts = 0
    const machineTranslatedKeys: string[] = []
    const packNamespaces: PackNamespaceOutput[] = []

    for (const ns of enNamespaces) {
      job.throwIfCancelled()
      const cfpaZh = cfpaIndex?.getNamespace(ns.ns) ?? null
      const community: Record<string, string> = {}
      const remaining: Record<string, string> = {}
      for (const [key, enText] of Object.entries(ns.en)) {
        const zh = cfpaZh?.[key]
        if (typeof zh === 'string' && zh.length > 0) community[key] = zh
        else if (typeof enText === 'string' && enText.length > 0) remaining[key] = enText
      }
      communityKeys += Object.keys(community).length
      const machine: Record<string, string> = {}
      const remainingKeys = Object.keys(remaining)

      if (remainingKeys.length > 0 && provider) {
        const uncached: Array<{ key: string; source: string; protectedText: string; cacheKey: string }> = []
        for (const key of remainingKeys) {
          const source = remaining[key]
          const cacheKey = translationCacheKey({
            provider: provider.id === 'deepl' ? 'deepl' : 'ollama',
            model: provider.model,
            glossaryVersion,
            sourceText: source,
          })
          const cached = this.cache.lookup(provider.id, cacheKey)
          if (cached !== null && cached.trim().length > 0) {
            machine[key] = cached
            machineKeys += 1
            machineTranslatedKeys.push(`${ns.ns}:${key}`)
          } else {
            uncached.push({
              key,
              source,
              protectedText: protectText(source, glossary).text,
              cacheKey,
            })
          }
        }
        for (let start = 0; start < uncached.length; start += this.batchSize) {
          job.throwIfCancelled()
          const batch = uncached.slice(start, start + this.batchSize)
          const translated = await this.callProvider(provider, batch.map((item) => item.protectedText))
          const retry: typeof batch = []
          for (let index = 0; index < batch.length; index += 1) {
            const item = batch[index]
            const result = restoreAndValidate(item.source, translated[index] ?? '', glossary)
            if (result.ok) {
              this.cache.set(provider.id, item.cacheKey, result.text)
              machine[item.key] = result.text
              machineKeys += 1
              machineTranslatedKeys.push(`${ns.ns}:${item.key}`)
            } else {
              retry.push(item)
            }
          }
          if (retry.length > 0) {
            job.throwIfCancelled()
            const second = await this.callProvider(provider, retry.map((item) => item.protectedText))
            for (let index = 0; index < retry.length; index += 1) {
              const item = retry[index]
              const result = restoreAndValidate(item.source, second[index] ?? '', glossary)
              if (result.ok) {
                this.cache.set(provider.id, item.cacheKey, result.text)
                machine[item.key] = result.text
                machineKeys += 1
                machineTranslatedKeys.push(`${ns.ns}:${item.key}`)
              } else {
                failedAttempts += 1
                machineFailures.push({
                  mod: bundle.file,
                  key: `${ns.ns}:${item.key}`,
                  reason: result.reason ?? '译文校验失败',
                })
              }
            }
          }
        }
      }

      const merged: Record<string, string> = { ...community, ...machine }
      if (Object.keys(merged).length > 0) packNamespaces.push({ ns: ns.ns, entries: merged })
    }

    const covered = communityKeys + machineKeys
    const uncovered = Math.max(0, totalKeys - covered)
    // Uncovered keys either never had a usable translation or failed guard
    // validation; `machineFailures` lists the validated-failure details.
    const failedKeys = uncovered
    let status: I18nModStatus
    let reason: string | null = null
    if (covered === 0) {
      status = 'missing'
      if (!settings.allowOnlineTranslate) reason = '缺少汉化（未开启联网翻译）'
      else if (!provider) reason = '缺少汉化（联网翻译不可用）'
      else reason = '缺少汉化（无可用译文）'
    } else if (communityKeys > 0 && machineKeys > 0 && uncovered === 0) {
      status = 'community-machine'
    } else if (communityKeys > 0 && uncovered === 0) {
      status = 'community'
    } else if (communityKeys === 0 && machineKeys > 0 && uncovered === 0) {
      status = 'machine'
    } else {
      status = 'partial'
      const parts: string[] = []
      if (uncovered > 0) parts.push(`未翻译 ${uncovered} 条（游戏内回退英文）`)
      if (provider && failedAttempts > 0) parts.push(`部分机翻未通过校验（${failedAttempts} 条）`)
      reason = parts.join('；') || null
    }

    return {
      report: {
        file: bundle.file,
        modId: bundle.modId,
        modName: bundle.modName,
        status,
        namespaces: nsNames,
        totalKeys,
        communityKeys,
        machineKeys,
        failedKeys,
        machineTranslatedKeys,
        reason,
      },
      packNamespaces,
    }
  }

  private async callProvider(provider: TranslationProvider, texts: string[]): Promise<string[]> {
    if (texts.length === 0) return []
    try {
      const out = await provider.translateBatch(texts)
      if (!Array.isArray(out) || out.length !== texts.length) {
        throw new I18nProviderError(
          'MODS.I18N_PROVIDER_UNAVAILABLE',
          '翻译服务返回的译文条数与请求不一致',
        )
      }
      return out
    } catch (error) {
      if (isFatalProviderError(error)) throw error
      throw new I18nProviderError(
        'MODS.I18N_PROVIDER_UNAVAILABLE',
        `翻译服务调用失败：${messageOf(error)}`,
        { retryable: true },
      )
    }
  }
}

export function createI18nService(options: I18nServiceOptions): I18nService {
  return new I18nService(options)
}
