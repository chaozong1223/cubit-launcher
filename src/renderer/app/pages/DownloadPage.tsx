import { useEffect, useMemo, useState } from 'react'
import type { DownloadProgress, DownloadStage, InstallPlanSummary, ManifestVersion } from '@shared/download'
import type { ModpackImportProgress } from '@shared/mods'
import type { LoaderProgress, LoaderType } from '@shared/loader'
import { useBackend } from '../data/BackendContext'
import { describeError, type UiErrorInfo } from '../data/backend'
import { useAsync } from '../data/useAsync'
import { useSystem } from '../system'
import { navigate, useRoute } from '../router'
import {
  Badge,
  Banner,
  Button,
  Card,
  DataStateNotice,
  EmptyState,
  Field,
  PageHeader,
  Progress,
  Select,
  Skeleton,
  Switch,
  Tag,
} from '../ui'
import { Icon } from '../icons'

type InstallType = 'vanilla' | 'forge' | 'neoforge' | 'fabric' | 'quilt'

const TYPES: ReadonlyArray<{ value: InstallType; label: string; supported: boolean }> = [
  { value: 'vanilla', label: '原版', supported: true },
  { value: 'forge', label: 'Forge', supported: true },
  { value: 'neoforge', label: 'NeoForge', supported: true },
  { value: 'fabric', label: 'Fabric', supported: true },
  { value: 'quilt', label: 'Quilt', supported: true },
]

const STAGE_LABEL: Record<DownloadStage, string> = {
  idle: '准备',
  manifest: '版本清单',
  'version-json': '版本 JSON',
  client: '客户端 JAR',
  libraries: '依赖库',
  logging: '日志配置',
  'assets-index': '资源索引',
  assets: '资源文件',
  files: '模组文件',
  done: '完成',
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function formatSpeed(bytesPerSec: number): string {
  return bytesPerSec > 0 ? `${formatBytes(bytesPerSec)}/s` : '—'
}

/** ETA is derived only from the live event's byte counters and measured speed. */
function formatEta(progress: DownloadProgress): string {
  if (progress.state !== 'running' || progress.bytesPerSec <= 0 || progress.bytesTotal <= progress.bytesDone) {
    return '—'
  }
  const seconds = Math.ceil((progress.bytesTotal - progress.bytesDone) / progress.bytesPerSec)
  if (seconds < 60) return `${seconds} 秒`
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} 分钟`
  return `${(seconds / 3600).toFixed(1)} 小时`
}

function versionLabel(version: ManifestVersion): string {
  return version.type === 'release' ? version.id : `${version.id} · ${version.type}`
}

type McTab = 'release' | 'snapshot' | 'april' | 'legacy'

const MC_TABS: ReadonlyArray<{ value: McTab; label: string }> = [
  { value: 'release', label: '正式版' },
  { value: 'snapshot', label: '快照' },
  { value: 'april', label: '愚人节版' },
  { value: 'legacy', label: '远古版' },
]

/**
 * Mojang ships April Fools snapshots as plain `snapshot` entries; the id is the
 * only signal. HMCL/PCL keep the same hardcoded list plus a pattern fallback,
 * because new ones keep appearing.
 */
const APRIL_FOOLS_IDS = new Set([
  '15w14a',
  '1.RV-Pre1',
  '3D Shareware v1.34',
  '20w14infinite',
  '20w14infinity',
  '22w13oneblockatatime',
  '23w13a_or_b',
  '24w14potato',
  '25w14craftmine',
])

function isAprilFools(version: { id: string; type: string }): boolean {
  if (version.type !== 'snapshot') return false
  if (APRIL_FOOLS_IDS.has(version.id)) return true
  return /_or_|oneblockatatime|potato|craftmine|infinity|shareware|RV-Pre/i.test(version.id)
}

function formatReleaseDate(value: string | null | undefined): string {
  if (!value) return '日期未知'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '日期未知'
  return date.toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
}

function versionTypeLabel(type: string): string {
  switch (type) {
    case 'release': return '正式版'
    case 'snapshot': return '快照'
    case 'old_beta': return '远古 beta'
    case 'old_alpha': return '远古 alpha'
    default: return type
  }
}

/** Icon tier follows the manifest type: release = green, snapshot = purple, legacy = grey. */
function versionIconClass(type: string): string {
  if (type === 'snapshot') return ' ver-row__icon--snap'
  if (type !== 'release') return ' ver-row__icon--old'
  return ''
}

function TaskCard({ progress, onPause, onResume, onCancel, onDismiss }: {
  progress: DownloadProgress
  onPause: () => void
  onResume: () => void
  onCancel: () => void
  onDismiss?: () => void
}) {
  const pct = progress.bytesTotal > 0 ? (progress.bytesDone / progress.bytesTotal) * 100 : null
  const active = progress.state === 'running' || progress.state === 'queued' || progress.state === 'paused'
  return (
    <div className="nw-task-card">
      <div className="nw-task-card__head">
        <div>
          <div className="nw-task-card__title">
            {progress.versionId ? `安装 ${progress.versionId}` : '下载任务'}
            <Tag>{progress.kind}</Tag>
          </div>
          <div className="nw-task-card__sub">
            {STAGE_LABEL[progress.stage]} · {progress.done}/{progress.total} 文件
            {progress.failed ? ` · ${progress.failed} 失败` : ''}
            {progress.source ? ` · ${progress.source}` : ''}
          </div>
        </div>
        <div className="nw-task-card__badges">
          <Badge tone={progress.state === 'done' ? 'success' : progress.state === 'failed' ? 'danger' : progress.state === 'paused' ? 'warning' : 'accent'} dot>
            {progress.state}
          </Badge>
          {onDismiss && !active ? (
            <Button size="xs" variant="ghost" icon="close" aria-label="隐藏这个任务" onClick={onDismiss} />
          ) : null}
        </div>
      </div>
      <Progress value={pct} tone={progress.state === 'failed' ? 'danger' : progress.state === 'done' ? 'success' : 'accent'} label={`${progress.versionId ?? '任务'}进度`} />
      <div className="nw-task-card__stats">
        <span>{progress.bytesTotal > 0 ? `${formatBytes(progress.bytesDone)} / ${formatBytes(progress.bytesTotal)}` : '大小未知'}</span>
        <span>速度 {formatSpeed(progress.bytesPerSec)}</span>
        <span>剩余 {formatEta(progress)}</span>
        <span>{progress.currentFile ?? '等待当前文件'}</span>
      </div>
      {active ? (
        <div className="nw-task-card__actions">
          {progress.state === 'paused'
            ? <Button size="xs" variant="secondary" icon="play" onClick={onResume}>继续</Button>
            : <Button size="xs" variant="secondary" icon="pause" onClick={onPause}>暂停</Button>}
          <Button size="xs" variant="danger-ghost" icon="close" onClick={onCancel}>取消</Button>
        </div>
      ) : null}
      {progress.message ? <div className="nw-task-card__message">{progress.message}</div> : null}
    </div>
  )
}

/** A modpack import is a background job too: show it here, not only in its page. */
function ImportTaskCard({ progress }: { progress: ModpackImportProgress }) {
  const pct = progress.total > 0 ? (progress.done / progress.total) * 100 : null
  return (
    <div className="nw-task-card">
      <div className="nw-task-card__head">
        <div className="nw-task-card__title">
          <strong>导入整合包 {progress.instanceId}</strong>
          <Tag>{progress.format}</Tag>
        </div>
        <Badge tone={progress.state === 'done' ? 'success' : progress.state === 'failed' ? 'danger' : 'accent'}>
          {progress.state}
        </Badge>
      </div>
      <Progress value={pct} tone={progress.state === 'failed' ? 'danger' : 'accent'} label="导入进度" />
      <div className="nw-task-card__stats">
        <span>{progress.done}/{progress.total} 文件</span>
        <span>{formatBytes(progress.bytesDone)}{progress.bytesTotal > 0 ? ` / ${formatBytes(progress.bytesTotal)}` : ''}</span>
        <span>{progress.currentFile ?? '等待当前文件'}</span>
      </div>
      {progress.message ? <div className="nw-task-card__message">{progress.message}</div> : null}
    </div>
  )
}

export function DownloadPage() {
  const backend = useBackend()
  const system = useSystem()
  const route = useRoute()
  const prefill = useMemo(() => {
    const q = route.query
    if (!q) return null
    const mc = (q.mc ?? '').trim()
    const loader = (q.loader ?? '').trim().toLowerCase()
    const loaderVersion = (q.loaderVersion ?? '').trim()
    if (!mc && !loader && !loaderVersion) return null
    return { mc: mc || null, loader: loader || null, loaderVersion: loaderVersion || null }
  }, [route.query])
  const sources = useAsync(() => backend.downloads.sources(), [])
  const manifest = useAsync(() => backend.downloads.manifest(false), [])
  const java = useAsync(() => backend.java.detect(false), [])
  const tasks = useAsync(() => backend.downloads.list(), [])
  const [type, setType] = useState<InstallType>('vanilla')
  const [versionId, setVersionId] = useState('')
  const [mcTab, setMcTab] = useState<McTab>('release')
  const [mcQuery, setMcQuery] = useState('')
  const [loaderVersion, setLoaderVersion] = useState('')
  const [prefillLoaderResolved, setPrefillLoaderResolved] = useState(false)
  const [loaderTouched, setLoaderTouched] = useState(false)
  const [loaderProgress, setLoaderProgress] = useState<LoaderProgress | null>(null)
  const [loaderLines, setLoaderLines] = useState<string[]>([])
  const [loaderError, setLoaderError] = useState<UiErrorInfo | null>(null)
  const [allowUnverified, setAllowUnverified] = useState(false)
  // The raw manifest is reference data, not the primary control: keep it
  // collapsed until someone actually wants to inspect or pick from it.
  const [showManifest, setShowManifest] = useState(false)
  // Same idea for the version picker: two quick cards stay visible, the long
  // list is reference data behind a toggle.
  const [showVersionList, setShowVersionList] = useState(false)
  const [javaStage, setJavaStage] = useState<string | null>(null)
  const loaderType: LoaderType | null = type === 'vanilla' ? null : type as LoaderType
  const loaderList = useAsync(
    () => (loaderType && versionId ? backend.loader.list(loaderType, versionId, false) : Promise.resolve(null)),
    [loaderType, versionId],
  )
  const [isolate, setIsolate] = useState(true)
  const [liveProgress, setLiveProgress] = useState<Record<string, DownloadProgress>>({})
  // Modpack imports are jobs of the mods module; surface them in this panel too.
  const [importProgress, setImportProgress] = useState<Record<string, ModpackImportProgress>>({})
  const [plan, setPlan] = useState<InstallPlanSummary | null>(null)
  const [planError, setPlanError] = useState<UiErrorInfo | null>(null)
  const [planBusy, setPlanBusy] = useState(false)
  const [actionError, setActionError] = useState<UiErrorInfo | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const offProgress = backend.downloads.subscribeProgress((progress) => {
      setLiveProgress((prev) => ({ ...prev, [progress.jobId]: progress }))
    })
    const offFinished = backend.downloads.subscribeFinished(() => {
      tasks.reload()
      setBusy(false)
    })
    const offLoaderProgress = backend.loader.subscribeProgress((progress) => {
      setLoaderProgress(progress)
      if (progress.state === 'failed') {
        setLoaderError({ kind: 'error', title: '加载器安装失败', detail: progress.message ?? progress.currentTask ?? '安装器返回失败', retryable: true })
      }
    })
    const offLoaderLog = backend.loader.subscribeLog((event) => {
      setLoaderLines((prev) => [...prev, ...event.lines].slice(-8))
    })
    const offLoaderFinished = backend.loader.subscribeFinished((event) => {
      setBusy(false)
      if (!event.ok) {
        setLoaderError({ kind: 'error', title: '加载器安装失败', detail: event.error?.message ?? '安装器返回失败', retryable: true })
      } else {
        setLoaderProgress((prev) => (prev ? { ...prev, state: 'done', stage: 'done' } : prev))
        setLoaderLines([])
      }
    })
    const offImportProgress = backend.mods.subscribeImportProgress((progress) => {
      setImportProgress((prev) => ({ ...prev, [progress.jobId]: progress }))
    })
    const offImportFinished = backend.mods.subscribeImportFinished((event) => {
      setImportProgress((prev) => {
        const next = { ...prev }
        delete next[event.jobId]
        return next
      })
    })
    return () => {
      offProgress()
      offFinished()
      offLoaderProgress()
      offLoaderLog()
      offLoaderFinished()
      offImportProgress()
      offImportFinished()
    }
  }, [backend, tasks.reload])

  useEffect(() => {
    setPrefillLoaderResolved(false)
    setLoaderTouched(false)
  }, [prefill])

  useEffect(() => {
    if (!prefill || !prefill.mc) return
    if (manifest.status !== 'ready' || !manifest.data) return
    if (manifest.data.versions.some((version) => version.id === prefill.mc)) {
      setVersionId((current) => (current === prefill.mc ? current : (prefill.mc as string)))
    }
  }, [prefill, manifest.status, manifest.data])

  useEffect(() => {
    if (!prefill || !prefill.loader) return
    if (!TYPES.some((item) => item.value === prefill.loader)) return
    setType(prefill.loader as InstallType)
  }, [prefill])

  // Resolve the preselector's exact loader version once the real loader list
  // for the selected type/MC arrives. Missing versions stay blank instead of
  // silently falling back to "recommended".
  useEffect(() => {
    if (prefillLoaderResolved) return
    if (loaderTouched) {
      setPrefillLoaderResolved(true)
      return
    }
    const requested = prefill?.loaderVersion ?? null
    if (!requested) {
      setPrefillLoaderResolved(true)
      return
    }
    if (!loaderType || !versionId) return
    if (loaderList.status !== 'ready' || !loaderList.data) return
    const exists = loaderList.data.versions.some((version) => version.version === requested)
    setLoaderVersion(exists ? requested : '')
    setPrefillLoaderResolved(true)
  }, [
    prefillLoaderResolved,
    loaderTouched,
    prefill?.loaderVersion,
    loaderType,
    versionId,
    loaderList.status,
    loaderList.data,
  ])

  useEffect(() => {
    if (!loaderType) {
      setLoaderVersion('')
      return
    }
    const versions = loaderList.data?.versions ?? []
    if (versions.length === 0) return
    const requested = prefill?.loaderVersion ?? ''
    if (requested && !loaderTouched) {
      if (!prefillLoaderResolved) return
      if (versions.some((version) => version.version === requested)) {
        if (loaderVersion !== requested) setLoaderVersion(requested)
      } else if (loaderVersion !== '') {
        setLoaderVersion('')
      }
      return
    }
    if (!versions.some((version) => version.version === loaderVersion)) {
      setLoaderVersion((versions.find((version) => version.recommended) ?? versions.find((version) => version.stable) ?? versions[0]).version)
    }
  }, [loaderType, loaderList.data, loaderVersion, prefill?.loaderVersion, loaderTouched, prefillLoaderResolved])

  const versions = manifest.data?.versions ?? []
  const selected = versions.find((version) => version.id === versionId) ?? null

  const releaseVersions = versions.filter((version) => version.type === 'release')
  const aprilVersions = versions.filter(isAprilFools)
  const snapshotVersions = versions.filter(
    (version) => version.type === 'snapshot' && !isAprilFools(version),
  )
  const legacyVersions = versions.filter(
    (version) => version.type === 'old_beta' || version.type === 'old_alpha',
  )
  const latestRelease = releaseVersions[0] ?? null
  const latestSnapshot = snapshotVersions[0] ?? null
  const query = mcQuery.trim().toLowerCase()
  const tabVersions = (
    mcTab === 'release'
      ? releaseVersions
      : mcTab === 'snapshot'
        ? snapshotVersions
        : mcTab === 'april'
          ? aprilVersions
          : legacyVersions
  )
    .filter((version) => (query ? version.id.toLowerCase().includes(query) : true))
    .slice(0, 60)
  const pickVersion = (id: string) => {
    setVersionId(id)
    setLoaderTouched(true)
    setPlan(null)
    setPlanError(null)
  }
  const typeInfo = TYPES.find((item) => item.value === type)
  const downloadPending = sources.status === 'not-wired' || sources.status === 'error'
  const downloadInfo = downloadPending ? describeError(sources.error) : null
  const manifestPending = manifest.status === 'not-wired' || manifest.status === 'error'
  const manifestInfo = manifestPending ? describeError(manifest.error) : null
  const tasksPending = tasks.status === 'not-wired' || tasks.status === 'error'
  const tasksInfo = tasksPending ? describeError(tasks.error) : null
  const javaPending = java.status === 'not-wired' || java.status === 'error'
  const javaInfo = javaPending ? describeError(java.error) : null
  const loaderPending = loaderList.status === 'not-wired' || loaderList.status === 'error'
  const loaderInfo = loaderPending ? describeError(loaderList.error) : null
  const loaderVersions = loaderList.data?.versions ?? []
  const loaderChoice = loaderVersions.find((version) => version.version === loaderVersion) ?? null
  const loaderReady = type === 'vanilla' || Boolean(loaderVersion) && loaderList.status === 'ready'
  const canInstall = typeInfo?.supported === true && Boolean(versionId) && !manifestPending && !downloadPending && loaderReady
  const prefillLoaderLabel = prefill?.loader
    ? (TYPES.find((item) => item.value === prefill.loader)?.label ?? prefill.loader)
    : '未知'
  const prefillMcMissing = Boolean(
    prefill?.mc &&
      manifest.status === 'ready' &&
      manifest.data &&
      !manifest.data.versions.some((version) => version.id === prefill.mc),
  )
  const prefillLoaderUnsupported = Boolean(
    prefill?.loader && !TYPES.some((item) => item.value === prefill.loader),
  )
  const prefillLoaderMissing = Boolean(
    prefill?.loaderVersion &&
      loaderType &&
      versionId &&
      loaderList.status === 'ready' &&
      loaderList.data &&
      !loaderList.data.versions.some((version) => version.version === prefill.loaderVersion),
  )

  const mergedTasks = useMemo(() => {
    const map = new Map<string, DownloadProgress>()
    for (const task of tasks.data ?? []) map.set(task.jobId, task)
    for (const [jobId, task] of Object.entries(liveProgress)) map.set(jobId, task)
    return [...map.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }, [tasks.data, liveProgress])

  // Finished tasks disappear on their own (a few seconds of "done" feedback),
  // instead of sitting in the panel until the app restarts. The loader panel is
  // a separate card, so it needs the same treatment.
  const [dismissedJobs, setDismissedJobs] = useState<Set<string>>(new Set())
  const [loaderHidden, setLoaderHidden] = useState(false)
  const loaderFinished = loaderProgress !== null &&
    (loaderProgress.state === 'done' || loaderProgress.state === 'failed')
  useEffect(() => {
    setLoaderHidden(false)
    if (!loaderFinished) return
    const timer = setTimeout(() => setLoaderHidden(true), 6000)
    return () => clearTimeout(timer)
  }, [loaderFinished, loaderProgress?.state, loaderProgress?.loaderVersion])

  const showLoaderCard = loaderProgress !== null && !loaderHidden

  const finishedKey = mergedTasks
    .filter((task) => task.state === 'done' || task.state === 'cancelled')
    .map((task) => task.jobId)
    .sort()
    .join(',')
  useEffect(() => {
    if (!finishedKey) return
    const ids = finishedKey.split(',')
    const timers = ids.map((jobId) =>
      setTimeout(() => {
        setDismissedJobs((previous) => {
          if (previous.has(jobId)) return previous
          const next = new Set(previous)
          next.add(jobId)
          return next
        })
      }, 6000),
    )
    return () => timers.forEach((timer) => clearTimeout(timer))
  }, [finishedKey])

  const visibleTasks = mergedTasks.filter((task) => !dismissedJobs.has(task.jobId))

  /**
   * Make sure a JVM matching the version's requirement exists, downloading the
   * Mojang/Adoptium runtime when nothing suitable is installed. Without this the
   * game launches on a mismatched Java and dies with native crashes that look
   * like launcher bugs.
   */
  const ensureJava = async (targetVersionId: string): Promise<void> => {
    let required: number | null = null
    try {
      const requirement = await backend.java.requirement(targetVersionId)
      required = requirement.requiredMajor
    } catch {
      return
    }
    if (!required) return
    const detected = await backend.java.detect(true).catch(() => null)
    const installed = (detected?.candidates ?? []).some((candidate) => candidate.version.major === required)
    if (installed) return

    setJavaStage(`缺少 Java ${required}，正在自动下载…`)
    const job = await backend.java.download({ major: required, source: 'auto', force: false })
    for (let attempt = 0; attempt < 900; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2000))
      const progress = await backend.java.downloadStatus(job.jobId).catch(() => null)
      if (!progress) continue
      setJavaStage(
        `下载 Java ${required} · ${progress.stage}${progress.percent === null ? '' : ` ${Math.round(progress.percent)}%`}`,
      )
      if (progress.state === 'done') {
        setJavaStage(null)
        return
      }
      if (progress.state === 'failed' || progress.state === 'cancelled') {
        setJavaStage(null)
        throw new Error(`Java ${required} 下载未完成（${progress.state}）：${progress.message ?? '没有更多信息'}`)
      }
    }
    setJavaStage(null)
    throw new Error(`Java ${required} 下载超时；可在设置 → Java 里重试`)
  }

  const install = async () => {
    if (!canInstall) return
    setBusy(true)
    setActionError(null)
    setLoaderError(null)
    try {
      await ensureJava(versionId)
      if (type === 'vanilla') {
        await backend.downloads.install(versionId)
        tasks.reload()
        return
      }
      const plan = await backend.loader.plan(type as LoaderType, versionId, loaderVersion || undefined)
      if (plan.installer?.hashSource === 'none' && !allowUnverified) {
        setLoaderError({
          kind: 'error',
          title: '安装器没有可校验哈希',
          detail: '需要先勾选“允许无上游哈希的安装器”，或换一个来源/版本；这是 SEC-EXE-05 的明确同意。',
          retryable: false,
        })
        return
      }
      await backend.loader.install({
        type: type as LoaderType,
        mcVersion: versionId,
        loaderVersion: loaderVersion || undefined,
        confirmSha1: plan.installer?.sha1 ?? null,
        allowUnverifiedInstaller: allowUnverified,
      })
    } catch (cause) {
      setActionError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const previewPlan = async () => {
    if (!versionId) return
    setPlanBusy(true)
    setPlanError(null)
    try {
      setPlan(await backend.downloads.plan(versionId))
    } catch (cause) {
      setPlan(null)
      setPlanError(describeError(cause))
    } finally {
      setPlanBusy(false)
    }
  }

  return (
    <>
      <PageHeader
        title="安装与下载"
        subtitle={manifest.data
          ? `版本清单来自 ${manifest.data.source}${manifest.data.cached ? '（缓存）' : ''}；最后获取 ${new Date(manifest.data.fetchedAt).toLocaleString('zh-CN')}`
          : '版本清单与下载任务来自真实 download 模块；未接入时明确显示等待状态。'}
        actions={(
          <>
            <Button variant="secondary" icon="folder" onClick={() => void backend.system.openDataDir()}>下载目录</Button>
            <Button variant="secondary" icon="refresh" onClick={() => { manifest.reload(); tasks.reload(); sources.reload() }} disabled={manifest.status === 'loading'}>刷新清单</Button>
          </>
        )}
      />

      {downloadInfo ? (
        <Banner
          tone="warning"
          title="下载模块尚未接入当前渲染层"
          icon="flask"
          actions={(
            <>
              <Button size="sm" variant="secondary" icon="refresh" onClick={sources.reload}>重新探测</Button>
              <Button size="sm" variant="ghost" onClick={() => navigate('/about')}>模块状态</Button>
            </>
          )}
        >
          {downloadInfo.detail}
        </Banner>
      ) : null}

      {prefill ? (
        <Banner
          tone="info"
          title={`来自联机房间：房主使用 Minecraft ${prefill.mc ?? '未知'} · ${prefillLoaderLabel}${prefill.loaderVersion ? ` ${prefill.loaderVersion}` : ''}`}
          actions={(
            <Button size="xs" variant="ghost" onClick={() => navigate('/download')}>
              清除预选
            </Button>
          )}
        >
          已按房间信息预选版本与加载器，请确认后点击「开始安装」。
          {prefillMcMissing ? ` 版本清单中没有 Minecraft ${prefill.mc}，请手动选择可用版本。` : ''}
          {prefillLoaderUnsupported ? ` 加载器类型「${prefill.loader}」不受支持。` : ''}
          {prefillLoaderMissing ? ` 未找到加载器版本 ${prefill.loaderVersion}，请手动选择兼容版本。` : ''}
        </Banner>
      ) : null}

      <div className="ver-picker" id="dl-versions">
        {/* Quick picks stay visible even when the long list is collapsed. */}
        <div className="ver-heroes">
          <button
            type="button"
            className="ver-hero"
            disabled={!latestRelease}
            onClick={() => latestRelease && pickVersion(latestRelease.id)}
          >
            <span className="ver-hero__icon" aria-hidden="true" />
            <span className="ver-hero__text">
              <span className="ver-hero__kicker">最新正式版</span>
              <span className="ver-hero__name">{latestRelease?.id ?? '—'}</span>
              <span className="ver-hero__meta">{latestRelease ? `发布于 ${formatReleaseDate(latestRelease.releaseTime)}` : '清单不可用'}</span>
            </span>
            <Icon name="chevron-right" className="ico ico--sm subtle" />
          </button>
          <button
            type="button"
            className="ver-hero"
            disabled={!latestSnapshot}
            onClick={() => latestSnapshot && pickVersion(latestSnapshot.id)}
          >
            <span className="ver-hero__icon ver-hero__icon--snap" aria-hidden="true" />
            <span className="ver-hero__text">
              <span className="ver-hero__kicker">最新预览版</span>
              <span className="ver-hero__name">{latestSnapshot?.id ?? '—'}</span>
              <span className="ver-hero__meta">{latestSnapshot ? `发布于 ${formatReleaseDate(latestSnapshot.releaseTime)}` : '清单不可用'}</span>
            </span>
            <Icon name="chevron-right" className="ico ico--sm subtle" />
          </button>
        </div>

        {/* The toggle sits under the two quick-pick cards. */}
        <div className="ver-picker__toggle">
          <Button
            size="sm"
            variant="secondary"
            icon={showVersionList ? 'chevron-down' : 'chevron-right'}
            onClick={() => setShowVersionList((previous) => !previous)}
          >
            {showVersionList ? '收起版本列表' : '展开全部版本'}
          </Button>
        </div>

        {!showVersionList ? null : (
        <div className="ver-expand">
        <div className="ver-pills">
          {MC_TABS.map((tab) => (
            <button
              key={tab.value}
              type="button"
              className={`ver-pill${mcTab === tab.value ? ' is-active' : ''}`}
              onClick={() => setMcTab(tab.value)}
            >
              {tab.label}
            </button>
          ))}
          <input
            className="input ver-search"
            placeholder="搜索版本 ID…"
            value={mcQuery}
            onChange={(event) => setMcQuery(event.target.value)}
            aria-label="搜索版本 ID"
          />
        </div>
        <div className="ver-list ver-list-cut" key={mcTab} role="listbox" aria-label="Minecraft 版本">
          {tabVersions.length === 0 ? (
            <div className="ver-list__empty">
              {manifest.status === 'loading' ? '正在读取版本清单…' : '这个分类下没有可显示的版本'}
            </div>
          ) : (
            tabVersions.map((version) => (
              <button
                key={version.id}
                type="button"
                role="option"
                aria-selected={versionId === version.id}
                className={`ver-row${versionId === version.id ? ' is-active' : ''}`}
                onClick={() => pickVersion(version.id)}
              >
                <span
                  className={`ver-row__icon${versionIconClass(version.type)}`}
                  aria-hidden="true"
                />
                <span className="ver-row__main">
                  <span className="ver-row__name">{version.id}</span>
                  <span className="ver-row__meta">
                    {formatReleaseDate(version.releaseTime)} · {versionTypeLabel(version.type)}
                  </span>
                </span>
              </button>
            ))
          )}
        </div>
        </div>
        )}
      </div>

      <div className="download-grid" id="dl-install">
        <Card className="install-card">
          <div className="tabs install-type-tabs" role="tablist" aria-label="安装类型">
            {TYPES.map((option) => (
              <button
                className={`tab tab--eased${type === option.value ? ' is-active' : ''}`}
                key={option.value}
                type="button"
                role="tab"
                aria-selected={type === option.value}
                onClick={() => { setType(option.value); setLoaderTouched(true) }}
              >
                {option.label}
              </button>
            ))}
          </div>

          {!typeInfo?.supported ? (
            <Banner tone="warning" title={`${typeInfo?.label ?? '加载器'} 安装器尚未接入`} icon="flask">
              当前 download 契约只实现原版安装。加载器选项和视觉位置已保留，但不会生成示例安装任务；接入 installer 后在这里回显真实阶段进度。
            </Banner>
          ) : null}
          {loaderInfo ? (
            <Banner tone="warning" title={`${typeInfo?.label ?? '加载器'} 清单不可用`} icon="flask">
              {loaderInfo.detail}
            </Banner>
          ) : null}

          <div className="form-grid install-form-anim" key={type}>
            <Field
              label="Minecraft 版本"
              hint={manifestInfo ? `版本清单不可用：${manifestInfo.title}` : selected ? `${selected.type} · ${selected.releaseTime ? new Date(selected.releaseTime).toLocaleDateString('zh-CN') : '发布日期未知'}` : '从真实 manifest 选择'}
            >
              <Select
                aria-label="Minecraft 版本"
                value={versionId}
                onChange={(event) => { setVersionId(event.target.value); setLoaderTouched(true); setPlan(null); setPlanError(null) }}
                disabled={manifest.status !== 'ready'}
              >
                <option value="">{manifest.status === 'loading' ? '正在读取版本清单…' : manifestInfo ? '版本清单不可用' : '选择一个版本'}</option>
                {/* Grouped like the tabs above: a flat 900-entry list buries the
                    release builds under snapshots. */}
                {releaseVersions.length > 0 ? (
                  <optgroup label="正式版">
                    {releaseVersions.map((version) => <option key={version.id} value={version.id}>{versionLabel(version)}</option>)}
                  </optgroup>
                ) : null}
                {snapshotVersions.length > 0 ? (
                  <optgroup label="快照">
                    {snapshotVersions.map((version) => <option key={version.id} value={version.id}>{versionLabel(version)}</option>)}
                  </optgroup>
                ) : null}
                {aprilVersions.length > 0 ? (
                  <optgroup label="愚人节版">
                    {aprilVersions.map((version) => <option key={version.id} value={version.id}>{versionLabel(version)}</option>)}
                  </optgroup>
                ) : null}
                {legacyVersions.length > 0 ? (
                  <optgroup label="远古版">
                    {legacyVersions.map((version) => <option key={version.id} value={version.id}>{versionLabel(version)}</option>)}
                  </optgroup>
                ) : null}
              </Select>
            </Field>
            <Field label="实例名称" hint="原版 install 只写入 versions；实例创建需要 instance 模块，当前不伪造名称。">
              <input className="input" value="" disabled placeholder="安装后由实例模块创建" />
            </Field>
            <Field
              label={`${typeInfo?.label ?? '加载器'} 版本`}
              hint={type === 'vanilla'
                ? '原版无需加载器版本'
                : loaderChoice
                  ? `${loaderChoice.stable ? '稳定' : '测试'}${loaderChoice.recommended ? ' · 推荐' : ''} · ${loaderChoice.installer ? `安装器 ${loaderChoice.installer.hashSource}` : 'meta-json'}`
                  : '来自 loader 模块的真实版本清单'}
            >
              <Select
                aria-label="加载器版本"
                value={loaderVersion}
                onChange={(event) => { setLoaderVersion(event.target.value); setLoaderTouched(true) }}
                disabled={type === 'vanilla' || !versionId || loaderList.status !== 'ready'}
              >
                <option value="">
                  {type === 'vanilla'
                    ? '原版无需加载器'
                    : !versionId
                      ? '先选择游戏版本'
                      : loaderList.status === 'loading'
                        ? '正在读取…'
                        : loaderInfo
                          ? '清单不可用'
                          : loaderVersions.length === 0
                            ? '该版本没有可用的加载器版本'
                            : '选择加载器版本'}
                </option>
                {loaderVersions.map((version) => <option key={`${version.version}-${version.rawVersion ?? ''}`} value={version.version}>{version.version}{version.recommended ? ' · 推荐' : ''}</option>)}
              </Select>
            </Field>
            <Field label="版本隔离" hint="新安装默认隔离；实例设置落盘通道尚未接入">
              <div className="row gap-8" style={{ height: 32 }}>
                <Switch checked={isolate} onChange={setIsolate} label="版本隔离" disabled />
                <span className="caption muted">存档与模组保存在实例内</span>
              </div>
            </Field>
            <Field label="下载源" hint={sources.data ? `当前：${sources.data.activeSource ?? '自动选择'}` : '来源由 download.listSources 返回'}>
              <Select disabled aria-label="下载源">
                <option>{sources.data ? `${sources.data.preference} · ${sources.data.activeSource ?? '自动'}` : '等待下载源'}</option>
              </Select>
            </Field>
          </div>

          {loaderChoice?.installer?.hashSource === 'none' ? (
            <div className="row gap-8" style={{ marginTop: 10 }}>
              <Switch checked={allowUnverified} onChange={setAllowUnverified} label="允许无上游哈希的安装器" />
              <span className="caption subtle">该安装器没有可校验 SHA1；SEC-EXE-05 要求显式同意。</span>
            </div>
          ) : null}

          <div className="auto-java-row" style={{ marginTop: 14 }}>
            <div className="auto-java-row__text">
              {java.status === 'ready'
                ? <><strong>{java.data?.candidates.length ?? 0} 个 Java 候选</strong> · 真实探测结果</>
                : java.status === 'loading' ? '正在探测 Java…' : <><strong>Java 检测尚未接入</strong><br /><span className="subtle">{javaInfo?.detail ?? '等待 java 模块通道'}</span></>}
            </div>
            <Button size="xs" variant="ghost" onClick={java.reload} disabled={java.status === 'loading'}>重新探测</Button>
          </div>

          <div className="summary-strip">
            <span className="meta-chip"><Icon name="download" />文件：{selected ? '待生成计划' : '—'}</span>
            <span className="meta-chip"><Icon name="folder" />空间：{selected ? '待 plan' : '—'}</span>
            <span className="meta-chip"><Icon name="network" />源：{sources.data?.activeSource ?? '—'}</span>
          </div>

          <div className="install-actions">
            <Button variant="primary" size="lg" icon="download" disabled={!canInstall || busy} loading={busy} onClick={() => void install()} title={canInstall ? '开始真实安装' : '先选择版本并等待版本/加载器清单'}>
              开始安装
            </Button>
            <Button variant="secondary" size="lg" icon="search" disabled={!versionId || planBusy || type !== 'vanilla'} loading={planBusy} onClick={() => void previewPlan()}>
              检查安装计划
            </Button>
            <span className="caption subtle">
              {canInstall
                ? type === 'vanilla'
                  ? `将安装 ${selected?.id ?? ''}`
                  : `将通过 ${typeInfo?.label} 安装 ${loaderVersion}`
                : '版本与加载器清单就绪后启用'}
            </span>
          </div>

          {planError ? <div className="nw-inline-error">{planError.title}：{planError.detail}</div> : null}
          {plan ? (
            <div className="nw-plan">
              <div className="nw-plan__head"><strong><Icon name="package" /> 安装计划 · {plan.versionId}</strong><Badge tone="outline">dry-run</Badge></div>
              <div className="nw-plan__meta">
                <span>文件 {plan.files}（缺 {plan.missingFiles}）</span>
                <span>总大小 {formatBytes(plan.bytes)}</span>
                <span>需下载 {formatBytes(plan.missingBytes)}</span>
                <span>依赖库 {plan.libraries.allowed}/{plan.libraries.total}</span>
                <span>资源 {plan.assets.objects}</span>
              </div>
            </div>
          ) : null}

          {actionError ? <div className="nw-inline-error">{actionError.title}：{actionError.detail}{actionError.channel ? `（${actionError.channel}）` : ''}</div> : null}
          {loaderError ? <div className="nw-inline-error">{loaderError.title}：{loaderError.detail}</div> : null}
        </Card>

        <Card className="task-panel" id="dl-tasks">
          <div className="task-panel__head">
            <div>
              <div className="task-panel__title">{showLoaderCard ? '加载器安装任务' : '下载任务'}</div>
              <div className="task-panel__sub">
                {showLoaderCard ? <>来自 <code className="mono">mc:loader:evt:progress</code> 与 log 事件</> : <>来自 <code className="mono">mc:download:list</code> 与 progress 事件</>}
              </div>
            </div>
            <Badge tone={showLoaderCard ? (loaderProgress!.state === 'failed' ? 'danger' : loaderProgress!.state === 'done' ? 'success' : 'accent') : tasksPending ? 'warning' : mergedTasks.length ? 'accent' : 'outline'} dot>
              {showLoaderCard ? loaderProgress!.state : tasksPending ? '未接入' : `${mergedTasks.length} 个`}
            </Badge>
          </div>

          {showLoaderCard ? (
            <div className="nw-task-card" style={{ marginTop: 12 }}>
              <div className="nw-task-card__head">
                <div>
                  <div className="nw-task-card__title">{loaderProgress.type} {loaderProgress.loaderVersion}<Tag>{loaderProgress.mcVersion}</Tag></div>
                  <div className="nw-task-card__sub">{loaderProgress.stage} · {loaderProgress.currentTask ?? '等待安装器输出'}</div>
                </div>
                <div className="nw-task-card__badges">
                  <Badge tone={loaderProgress.state === 'failed' ? 'danger' : loaderProgress.state === 'done' ? 'success' : 'accent'}>{loaderProgress.state}</Badge>
                  {loaderProgress.state === 'done' || loaderProgress.state === 'failed' ? (
                    <Button size="xs" variant="ghost" icon="close" aria-label="隐藏加载器任务" onClick={() => setLoaderHidden(true)} />
                  ) : null}
                </div>
              </div>
              <Progress value={loaderProgress.percent} label="加载器安装进度" />
              <div className="nw-task-card__stats">
                <span>进度 {loaderProgress.percent === null ? '由安装器输出决定' : `${Math.round(loaderProgress.percent)}%`}</span>
                <span>{loaderProgress.message ?? '—'}</span>
              </div>
              {loaderLines.length ? <pre className="nw-loader-log">{loaderLines.join('\n')}</pre> : null}
            </div>
          ) : null}

          {javaStage ? (
        <div className="nw-task-card" style={{ marginBottom: 12 }}>
          <div className="nw-task-card__head">
            <div>
              <div className="nw-task-card__title">准备 Java 运行环境</div>
              <div className="nw-task-card__sub">{javaStage}</div>
            </div>
            <Badge tone="accent" dot>java</Badge>
          </div>
          <Progress value={null} label="Java 下载进度" />
        </div>
      ) : null}

      {tasks.status === 'loading' ? (
            <div className="nw-stack"><Skeleton className="skeleton--text" /><Skeleton className="skeleton--text" style={{ width: '70%' }} /></div>
          ) : tasksInfo ? (
            <DataStateNotice info={tasksInfo} onRetry={tasks.reload} />
          ) : visibleTasks.length === 0 && Object.keys(importProgress).length === 0 ? (
            <div className="nw-task-placeholder">
              <Icon name="download" />
              <strong>当前没有下载任务</strong>
              <p>选择版本并点击“开始安装”后，进度事件会在这里显示总量、速度与当前文件；不会用示例任务填充。</p>
              <div className="nw-task-slot"><span>总量 / 速度 / 当前文件</span><span>等待真实任务</span></div>
            </div>
          ) : (
            <div className="nw-task-list">
              {Object.values(importProgress).map((progress) => (
                <ImportTaskCard key={progress.jobId} progress={progress} />
              ))}
              {visibleTasks.map((task) => (
                <TaskCard
                  key={task.jobId}
                  progress={task}
                  onPause={() => void backend.downloads.pause(task.jobId).then(tasks.reload).catch((cause) => setActionError(describeError(cause)))}
                  onResume={() => void backend.downloads.resume(task.jobId).then(tasks.reload).catch((cause) => setActionError(describeError(cause)))}
                  onCancel={() => void backend.downloads.cancel(task.jobId).then(tasks.reload).catch((cause) => setActionError(describeError(cause)))}
                  onDismiss={() => setDismissedJobs((previous) => new Set(previous).add(task.jobId))}
                />
              ))}
            </div>
          )}
        </Card>
      </div>

      <Card className="queue-card" pad={false}>
        <div className="card__head" style={{ padding: '14px 14px 0' }}>
          <div>
            <h2 className="card__title">版本清单</h2>
            <div className="card__sub">
              {showManifest
                ? '真实 manifest 条目；不含示例版本。点一行可选中该版本。'
                : `已折叠（共 ${versions.length} 个版本）；展开可查看原始条目。`}
            </div>
          </div>
          <div className="row gap-8">
            <Button
              size="xs"
              variant="secondary"
              icon={showManifest ? 'chevron-down' : 'chevron-right'}
              onClick={() => setShowManifest((previous) => !previous)}
            >
              {showManifest ? '收起' : '展开'}
            </Button>
            <Button size="xs" variant="ghost" onClick={manifest.reload} disabled={manifest.status === 'loading'}>重新获取</Button>
          </div>
        </div>
        {!showManifest ? null : manifest.status === 'ready' && versions.length > 0 ? (
          <div className="nw-version-list">
            {versions.slice(0, 12).map((version) => (
              <button key={version.id} type="button" className={`nw-version-row${version.id === versionId ? ' is-selected' : ''}`} onClick={() => setVersionId(version.id)}>
                <span className="mono">{version.id}</span>
                <Tag>{version.type}</Tag>
                <span className="muted">{version.releaseTime ? new Date(version.releaseTime).toLocaleDateString('zh-CN') : '—'}</span>
                {version.sha1 ? <Badge tone="success">有校验</Badge> : <Badge tone="outline">无哈希</Badge>}
              </button>
            ))}
          </div>
        ) : (
          <div style={{ padding: '0 14px 14px' }}>
            <EmptyState
              icon="download"
              title={manifest.status === 'loading' ? '正在读取版本清单…' : '版本清单不可用'}
              description={manifestInfo?.detail ?? 'download 模块返回空清单。'}
              actions={<Button size="sm" variant="secondary" icon="refresh" onClick={manifest.reload}>重新获取</Button>}
            />
          </div>
        )}
      </Card>

      <div className="nw-context-note">
        <Icon name="info" />
        <span>原版安装由 t8 download 模块提供，加载器由 loader 模块安装（Forge/NeoForge 执行官方 installer，Fabric/Quilt 走 meta-json）；所有进度/速度/当前文件均来自真实事件或 plan，不使用示例值。</span>
      </div>
    </>
  )
}
