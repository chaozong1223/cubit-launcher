import { useEffect, useRef, useState } from 'react'
import type {
  I18nCheckResult,
  I18nModReport,
  I18nModStatus,
  I18nProgress,
  I18nSettingsPatch,
} from '@shared/mods'
import { useBackend } from '../data/BackendContext'
import { describeError, type UiErrorInfo } from '../data/backend'
import { useAsync } from '../data/useAsync'
import { Badge, Banner, Button, Card, Field, Input, Select, Switch } from '../ui'
import { Icon } from '../icons'

const MOD_STATUS: Record<I18nModStatus, { label: string; tone: 'success' | 'warning' | 'danger' | 'outline' | 'accent' }> = {
  builtin: { label: '已有汉化', tone: 'success' },
  community: { label: '社区汉化', tone: 'success' },
  'community-machine': { label: '社区汉化 + 机翻', tone: 'accent' },
  machine: { label: '机翻', tone: 'warning' },
  partial: { label: '部分翻译', tone: 'warning' },
  missing: { label: '缺少汉化', tone: 'outline' },
  failed: { label: '失败', tone: 'danger' },
  disabled: { label: '已禁用', tone: 'outline' },
}

const CHECK_STATUS_LABEL: Record<I18nCheckResult['mods'][number]['status'], string> = {
  builtin: '已有汉化',
  community: '社区汉化',
  'needs-machine': '待补全（需机翻或暂缺）',
  missing: '无可用文本',
  failed: '解析失败',
  disabled: '已禁用',
}

function formatTime(ms: number | null | undefined): string {
  if (!ms) return '未知'
  try {
    return new Date(ms).toLocaleString('zh-CN')
  } catch {
    return String(ms)
  }
}

function statusLabelOfReport(mod: I18nModReport): string {
  return MOD_STATUS[mod.status]?.label ?? mod.status
}

/**
 * Automatic localization panel (shown inside the mods tab of an instance).
 * Everything here is real backend state: CFPA pack metadata, local check of
 * each jar, job progress from JobRegistry events, the generated resource pack
 * and options.txt state.
 */
export function ModsI18nPanel({ instanceId }: { instanceId: string }) {
  const backend = useBackend()
  const status = useAsync(() => backend.mods.i18nStatus(instanceId), [instanceId, backend])
  const [check, setCheck] = useState<I18nCheckResult | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<UiErrorInfo | null>(null)
  const [job, setJob] = useState<I18nProgress | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<UiErrorInfo | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [apiKey, setApiKey] = useState('')
  const [ollamaModelDraft, setOllamaModelDraft] = useState('')
  const [ollamaUrlDraft, setOllamaUrlDraft] = useState('')
  const [showMods, setShowMods] = useState(false)
  const [expandedMod, setExpandedMod] = useState<string | null>(null)
  const autoCheckedFor = useRef<string | null>(null)

  const data = status.data ?? null
  const settings = data?.settings ?? null

  useEffect(() => {
    setCheck(null)
    setCheckError(null)
    setError(null)
    setNotice(null)
    setJob(null)
    setShowMods(false)
    setExpandedMod(null)
    setApiKey('')
  }, [instanceId])

  useEffect(() => {
    if (!settings) return
    setOllamaModelDraft(settings.ollamaModel)
    setOllamaUrlDraft(settings.ollamaBaseUrl)
  }, [settings?.ollamaModel, settings?.ollamaBaseUrl])

  useEffect(() => {
    const offs = [
      backend.mods.subscribeI18nProgress((event) => {
        if (event.instanceId === instanceId) setJob(event)
      }),
      backend.mods.subscribeI18nFinished((event) => {
        if (event.instanceId !== instanceId) return
        setJob(null)
        status.reload()
        if (event.ok && event.report) {
          const report = event.report
          setError(null)
          setNotice(
            `自动汉化完成：社区译文 ${report.counts.communityKeys} 条，机翻 ${report.counts.machineKeys} 条，未翻译/回退 ${report.counts.failedKeys} 条。${
              report.enabled
                ? '已写入 options.txt，重启游戏后生效。'
                : report.packPath
                  ? '资源包已生成，但本次未启用（见提示）。'
                  : '没有可写入资源包的译文。'
            }`,
          )
        } else if (event.error) {
          setNotice(null)
          setError({
            kind: 'error',
            title: '自动汉化失败',
            detail: `${event.error.message}（${event.error.code}）`,
            code: event.error.code,
            retryable: event.error.retryable,
          })
        }
      }),
    ]
    return () => offs.forEach((off) => off())
  }, [backend, instanceId, status.reload])

  useEffect(() => {
    if (data?.activeJob && !job) {
      setJob({ ...data.activeJob, instanceId })
    }
  }, [data?.activeJob, job, instanceId])

  const loadedSettings = data?.settings ?? null
  const autoCheckEnabled = loadedSettings?.autoCheck === true
  const runCheck = async (manual: boolean) => {
    setChecking(true)
    setCheckError(null)
    if (manual) setNotice(null)
    try {
      const result = await backend.mods.i18nCheck(instanceId)
      setCheck(result)
    } catch (cause) {
      setCheckError(describeError(cause))
    } finally {
      setChecking(false)
    }
  }

  useEffect(() => {
    if (!loadedSettings) return
    if (!autoCheckEnabled) return
    if (autoCheckedFor.current === instanceId) return
    autoCheckedFor.current = instanceId
    void runCheck(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoCheckEnabled, instanceId, loadedSettings !== null])

  const saveSettings = (patch: I18nSettingsPatch, message?: string) => {
    setBusy('settings')
    setError(null)
    setNotice(null)
    void (async () => {
      try {
        await backend.mods.i18nUpdateSettings(patch)
        if (message) setNotice(message)
        status.reload()
      } catch (cause) {
        setError(describeError(cause))
      } finally {
        setBusy(null)
      }
    })()
  }

  const saveDeepLKey = () => {
    const key = apiKey.trim()
    if (!key) {
      setError({ kind: 'error', title: 'DeepL API Key 为空', detail: '请输入 Key，或使用「清除 Key」。', retryable: false })
      return
    }
    setApiKey('')
    saveSettings({ deepLKey: key }, 'DeepL API Key 已保存（仅主进程持有，界面不回显）。')
  }

  const clearDeepLKey = () => {
    saveSettings({ deepLKey: '' }, '已清除 DeepL API Key。')
  }

  const saveOllama = () => {
    saveSettings(
      { ollamaModel: ollamaModelDraft.trim(), ollamaBaseUrl: ollamaUrlDraft.trim() },
      'Ollama 配置已保存；需要本机已安装 Ollama 并已 pull 对应模型。',
    )
  }

  const start = () => {
    setBusy('start')
    setError(null)
    setNotice(null)
    void (async () => {
      try {
        await backend.mods.i18nStart(instanceId)
        status.reload()
      } catch (cause) {
        setError(describeError(cause))
      } finally {
        setBusy(null)
      }
    })()
  }

  const cancel = () => {
    if (!job) return
    setBusy('cancel')
    void (async () => {
      try {
        await backend.mods.i18nCancel(job.jobId)
        setNotice('已请求取消：已成功缓存的译文会保留，不会写入半成品资源包。')
      } catch (cause) {
        setError(describeError(cause))
      } finally {
        setBusy(null)
      }
    })()
  }

  const clearCache = () => {
    setBusy('clear-cache')
    setError(null)
    void (async () => {
      try {
        const result = await backend.mods.i18nClearCache()
        setNotice(`已清除 ${result.cleared} 条翻译缓存。`)
        status.reload()
      } catch (cause) {
        setError(describeError(cause))
      } finally {
        setBusy(null)
      }
    })()
  }

  const removePack = () => {
    setBusy('remove-pack')
    setError(null)
    setNotice(null)
    void (async () => {
      try {
        const result = await backend.mods.i18nRemovePack(instanceId)
        setNotice(
          `已移除自动汉化资源包并恢复语言设置${result.restoredLanguage ? `（lang: ${result.restoredLanguage}）` : ''}。`,
        )
        status.reload()
      } catch (cause) {
        setError(describeError(cause))
      } finally {
        setBusy(null)
      }
    })()
  }

  const report = data?.report ?? null
  const pack = data?.pack ?? null
  const cfpaInfo = check?.cfpa ?? report?.cfpa ?? null
  const needsMachineSelectable = settings !== null
  const machineDisabledReason = !settings
    ? ''
    : settings.provider === 'deepl' && !settings.deepLKeyConfigured
      ? '需要先配置 DeepL API Key 才能开启联网翻译'
      : ''

  if (status.status === 'loading' && !data) {
    return (
      <Card className="i18n-panel">
        <div className="muted">正在读取自动汉化状态…</div>
      </Card>
    )
  }
  if (!data) {
    const info = describeError(status.error)
    return (
      <Card className="i18n-panel">
        <Banner tone="warning" title={info.title} actions={<Button size="sm" variant="secondary" icon="refresh" onClick={status.reload}>重试</Button>}>
          {info.detail}
        </Banner>
      </Card>
    )
  }

  const attentionMods = check
    ? check.mods.filter((mod) => mod.status === 'needs-machine' || mod.status === 'missing' || mod.status === 'failed')
    : []

  return (
    <Card className="i18n-panel">
      <div className="i18n-panel__head">
        <div>
          <div className="eyebrow">自动汉化</div>
          <h3><Icon name="info" />社区译文优先，可选机翻补全</h3>
          <p className="muted">
            不修改模组 jar：只为当前实例生成独立的资源包 <code className="mono">CubitAutoZhCn.zip</code>，
            并写入 <code className="mono">options.txt</code>（<code className="mono">lang:zh_cn</code> 与资源包条目）。
            优先级：模组自带中文 → CFPA 社区汉化 → 可选机翻（默认关闭）。
          </p>
        </div>
        <div className="row gap-8">
          <Button size="sm" variant="secondary" icon="refresh" loading={checking} disabled={busy !== null} onClick={() => void runCheck(true)}>
            立即检查
          </Button>
        </div>
      </div>

      {data.instanceRunning ? (
        <Banner tone="warning" title="实例正在运行">
          运行中不会写入 options.txt；点「一键汉化」仍可生成资源包，等关闭游戏后再点一次即可启用。
        </Banner>
      ) : null}

      {error ? <div className="nw-inline-error">{error.title}：{error.detail}</div> : null}
      {notice ? <Banner tone="success">{notice}</Banner> : null}

      <div className="i18n-grid">
        <section className="i18n-section">
          <h4>翻译设置</h4>
          <div className="i18n-row">
            <div>
              <strong>自动检查（默认开）</strong>
              <div className="muted">进入本页时检查 CFPA 更新与缺中文的模组；只提示，不会自动开始任务或发送机翻请求。</div>
            </div>
            <Switch
              checked={settings?.autoCheck ?? true}
              disabled={busy !== null}
              onChange={(enabled) => saveSettings({ autoCheck: enabled }, enabled ? '已开启自动检查。' : '已关闭自动检查。')}
              label="自动检查"
            />
          </div>
          <div className="i18n-row">
            <div>
              <strong>允许联网翻译（默认关）</strong>
              <div className="muted">
                开启后才会把缺失的英文条目发送到所选翻译服务（DeepL 会产生费用 / 文本将发给第三方；Ollama 仅本机）。
                关闭时只用模组自带中文与 CFPA 社区译文，仍可手动点一键汉化。
              </div>
              {machineDisabledReason ? <div className="i18n-hint-warn">{machineDisabledReason}</div> : null}
            </div>
            <Switch
              checked={settings?.allowOnlineTranslate ?? false}
              disabled={busy !== null || !needsMachineSelectable || machineDisabledReason.length > 0}
              onChange={(enabled) => saveSettings({ allowOnlineTranslate: enabled }, enabled ? '已允许联网翻译。' : '已关闭联网翻译。')}
              label="允许联网翻译"
            />
          </div>

          <div className="i18n-row i18n-row--stack">
            <Field label="翻译服务商" hint="DeepL 需要自备 API Key；Ollama 需本机安装并启动（默认 127.0.0.1:11434）。">
              <Select
                value={settings?.provider ?? 'deepl'}
                disabled={busy !== null}
                onChange={(event) => {
                  const provider = event.target.value as 'deepl' | 'ollama'
                  saveSettings({ provider }, provider === 'deepl' ? '已切换为 DeepL API。' : '已切换为本地 Ollama。')
                }}
                aria-label="翻译服务商"
              >
                <option value="deepl">DeepL API（用户自备 Key）</option>
                <option value="ollama">本地 Ollama（文本不出本机）</option>
              </Select>
            </Field>
          </div>

          {settings?.provider === 'deepl' ? (
            <div className="i18n-provider-box">
              <div className="i18n-provider-box__head">
                <strong>DeepL API</strong>
                <Badge tone={settings.deepLKeyConfigured ? 'success' : 'outline'}>
                  {settings.deepLKeyConfigured ? '已配置 Key' : '未配置 Key'}
                </Badge>
                <Badge tone={settings.secureStorageAvailable ? 'outline' : 'warning'}>
                  {settings.secureStorageAvailable ? '加密保存（safeStorage）' : '安全存储不可用：Key 仅本次会话有效'}
                </Badge>
              </div>
              <div className="i18n-inline-form">
                <Field label="DeepL API Key" hint="免费 Key 通常以 :fx 结尾；只保存在主进程，不会回显给界面。">
                  <Input
                    type="password"
                    value={apiKey}
                    onChange={(event) => setApiKey(event.target.value)}
                    placeholder={settings.deepLKeyConfigured ? '已配置（输入新 Key 可替换）' : '粘贴 DeepL API Key'}
                    aria-label="DeepL API Key"
                    autoComplete="off"
                  />
                </Field>
                <div className="row gap-8">
                  <Button size="sm" variant="primary" loading={busy === 'settings'} disabled={busy !== null || !apiKey.trim()} onClick={saveDeepLKey}>
                    保存 Key
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy !== null || !settings.deepLKeyConfigured} onClick={clearDeepLKey}>
                    清除 Key
                  </Button>
                </div>
              </div>
              <Field label="DeepL 模型选项" hint="默认不传 model_type；quality_optimized 质量更高、延迟略大。">
                <Select
                  value={settings.deepLModel}
                  disabled={busy !== null}
                  onChange={(event) =>
                    saveSettings(
                      { deepLModel: event.target.value as typeof settings.deepLModel },
                      'DeepL 模型选项已保存。',
                    )
                  }
                  aria-label="DeepL 模型选项"
                >
                  <option value="default">默认（不指定）</option>
                  <option value="quality_optimized">quality_optimized</option>
                  <option value="latency_optimized">latency_optimized</option>
                  <option value="prefer_quality_optimized">prefer_quality_optimized</option>
                </Select>
              </Field>
            </div>
          ) : (
            <div className="i18n-provider-box">
              <div className="i18n-provider-box__head">
                <strong>本地 Ollama</strong>
                <Badge tone="outline">仅允许本机回环地址</Badge>
              </div>
              <div className="i18n-inline-form">
                <Field label="模型" hint="例如 qwen3:4b（需先 ollama pull qwen3:4b）">
                  <Input
                    value={ollamaModelDraft}
                    onChange={(event) => setOllamaModelDraft(event.target.value)}
                    placeholder="qwen3:4b"
                    aria-label="Ollama 模型"
                  />
                </Field>
                <Field label="Ollama 地址" hint="只允许 http://127.0.0.1:11434 或 http://localhost:11434">
                  <Input
                    value={ollamaUrlDraft}
                    onChange={(event) => setOllamaUrlDraft(event.target.value)}
                    placeholder="http://127.0.0.1:11434"
                    aria-label="Ollama 地址"
                  />
                </Field>
                <div className="row gap-8">
                  <Button size="sm" variant="primary" loading={busy === 'settings'} disabled={busy !== null} onClick={saveOllama}>
                    保存 Ollama 配置
                  </Button>
                </div>
              </div>
            </div>
          )}
        </section>

        <section className="i18n-section">
          <h4>社区汉化包（CFPA）</h4>
          {cfpaInfo ? (
            <div className="i18n-facts">
              <div><span>Minecraft 版本</span><strong className="mono">{cfpaInfo.mcVersion}</strong></div>
              <div><span>资源包资产</span><strong className="mono">{cfpaInfo.asset}</strong></div>
              <div><span>MD5（官方校验）</span><strong className="mono">{cfpaInfo.md5}</strong></div>
              <div><span>缓存时间</span><strong>{formatTime(cfpaInfo.fetchedAt)}</strong></div>
              {check?.cfpa?.updateAvailable ? (
                <div><Badge tone="warning">检测到 CFPA 有更新：点「一键汉化」时会下载并校验</Badge></div>
              ) : null}
            </div>
          ) : (
            <div className="muted">
              {check?.cfpaNote ?? '尚未缓存适用于当前 MC 版本 / 加载器的 CFPA 社区汉化包；点「一键汉化」时会按需下载并校验官方 MD5。'}
            </div>
          )}
          {check?.cfpaNote ? <div className="i18n-hint-warn">{check.cfpaNote}</div> : null}
          <div className="muted i18n-attribution">
            社区译文来自 CFPAOrg/Minecraft-Mod-Language-Package（Release <code className="mono">autobuild</code>，运行时下载、不随启动器分发）。
            许可：<a href="https://creativecommons.org/licenses/by-nc-sa/4.0/" target="_blank" rel="noreferrer">CC BY-NC-SA 4.0</a>（非商业、相同方式共享）。
            来源：<a href="https://github.com/CFPAOrg/Minecraft-Mod-Language-Package" target="_blank" rel="noreferrer">github.com/CFPAOrg/Minecraft-Mod-Language-Package</a>。
          </div>
          <div className="i18n-row">
            <div>
              <strong>翻译缓存</strong>
              <div className="muted">跨实例共享，仅保存通过占位符校验的成功译文；缓存键包含服务商、模型、术语表与提示版本。</div>
            </div>
            <div className="row gap-8">
              <Badge tone="outline">{data.cacheEntries} 条</Badge>
              <Button size="sm" variant="ghost" loading={busy === 'clear-cache'} disabled={busy !== null || data.cacheEntries === 0} onClick={clearCache}>
                清除缓存
              </Button>
            </div>
          </div>
        </section>
      </div>

      <div className="i18n-actions">
        <Button variant="primary" icon="edit" loading={busy === 'start' || job !== null} disabled={busy !== null || job !== null} onClick={start}>
          {job ? '正在汉化…' : '一键汉化'}
        </Button>
        {job ? (
          <Button variant="danger-ghost" icon="close" loading={busy === 'cancel'} disabled={busy !== null} onClick={cancel}>
            取消任务
          </Button>
        ) : null}
        <span className="muted">
          {settings?.allowOnlineTranslate
            ? '联网翻译已开启：缺失条目会发送给所选服务商。'
            : '联网翻译未开启：只生成模组自带中文与 CFPA 社区译文。'}
        </span>
      </div>

      {job ? (
        <div className="i18n-progress">
          <div className="i18n-progress__head">
            <strong>任务进行中 · {job.stage}</strong>
            <Badge tone="warning">{job.total > 0 ? `${job.done}/${job.total}` : job.state}</Badge>
          </div>
          <div className="progress">
            <div className="progress__bar" style={{ width: `${job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 4}%` }} />
          </div>
          <div className="muted">{job.message ?? '处理中…'}{job.currentFile ? ` · ${job.currentFile}` : ''}</div>
        </div>
      ) : null}

      {report ? (
        <section className="i18n-section i18n-report">
          <div className="i18n-report__head">
            <h4>最近一次汉化结果</h4>
            <Badge tone={report.enabled ? 'success' : 'outline'}>
              {report.enabled ? '已启用（需重启游戏生效）' : '未启用'}
            </Badge>
          </div>
          <div className="i18n-facts">
            <div><span>生成时间</span><strong>{formatTime(report.generatedAt)}</strong></div>
            <div><span>资源包</span><strong className="mono">{report.packPath ?? '未生成'}</strong></div>
            <div><span>pack_format</span><strong className="mono">{report.packFormat ?? '—'}</strong></div>
            <div><span>语言</span><strong className="mono">{report.language ?? '未写入'}</strong></div>
            <div><span>社区译文</span><strong>{report.counts.communityKeys} 条</strong></div>
            <div><span>机翻</span><strong>{report.counts.machineKeys} 条</strong></div>
            <div><span>未翻译/回退</span><strong>{report.counts.failedKeys} 条</strong></div>
            <div><span>模组</span><strong>{report.counts.mods} 个（已有汉化 {report.counts.builtin}，社区 {report.counts.community}，社区+机翻 {report.counts.communityMachine}，机翻 {report.counts.machine}，部分 {report.counts.partial}，缺少 {report.counts.missing}，失败 {report.counts.failed}，禁用 {report.counts.disabled}）</strong></div>
          </div>
          {report.warnings.length > 0 ? (
            <div className="i18n-hint-warn">
              {report.warnings.map((warning) => <div key={warning}>{warning}</div>)}
            </div>
          ) : null}
          {pack && (pack.registered || pack.exists) ? (
            <div className="i18n-row">
              <div>
                <strong>恢复原语言 / 移除资源包</strong>
                <div className="muted">
                  只从 options.txt 的 resourcePacks 移除 <code className="mono">file/CubitAutoZhCn.zip</code> 并恢复首次应用前的 lang；
                  你之后改过的其他资源包保持不变。当前 options.txt：lang={pack.language ?? '未设置'}，
                  {pack.registered ? '已登记本资源包' : '未登记本资源包'}。
                </div>
              </div>
              <Button size="sm" variant="secondary" icon="refresh" loading={busy === 'remove-pack'} disabled={busy !== null || data.instanceRunning} onClick={removePack}>
                恢复原语言并禁用资源包
              </Button>
            </div>
          ) : null}
          <div className="i18n-report__rows">
            {report.mods
              .filter((mod) => mod.status !== 'builtin' && mod.status !== 'disabled')
              .slice(0, showMods ? report.mods.length : 12)
              .map((mod) => {
                const meta = MOD_STATUS[mod.status]
                const expanded = expandedMod === mod.file
                return (
                  <div className="i18n-mod-row" key={mod.file}>
                    <div className="i18n-mod-row__main">
                      <div className="i18n-mod-row__name">
                        <strong>{mod.modName ?? mod.modId ?? mod.file}</strong>
                        <span className="muted mono">{mod.file}{mod.modId ? ` · ${mod.modId}` : ''}</span>
                      </div>
                      <Badge tone={meta.tone}>{meta.label}</Badge>
                      <span className="muted">
                        {mod.totalKeys} 条 · 社区 {mod.communityKeys} · 机翻 {mod.machineKeys}
                        {mod.failedKeys > 0 ? ` · 未译/回退 ${mod.failedKeys}` : ''}
                      </span>
                      {mod.machineKeys > 0 || mod.failedKeys > 0 ? (
                        <Button size="xs" variant="ghost" onClick={() => setExpandedMod(expanded ? null : mod.file)}>
                          {expanded ? '收起' : '查看机翻/失败 key'}
                        </Button>
                      ) : null}
                    </div>
                    {mod.reason ? <div className="i18n-mod-row__reason muted">{mod.reason}</div> : null}
                    {expanded ? (
                      <div className="i18n-mod-row__detail">
                        {mod.machineTranslatedKeys.length > 0 ? (
                          <div>
                            <strong>机翻 key（{mod.machineTranslatedKeys.length}）：</strong>
                            <span className="mono">{mod.machineTranslatedKeys.slice(0, 200).join(', ')}{mod.machineTranslatedKeys.length > 200 ? ' …' : ''}</span>
                          </div>
                        ) : null}
                        {report.machineFailures.filter((failure) => failure.mod === mod.file).length > 0 ? (
                          <div>
                            <strong>失败/回退 key：</strong>
                            {report.machineFailures
                              .filter((failure) => failure.mod === mod.file)
                              .slice(0, 50)
                              .map((failure) => (
                                <div key={`${failure.key}-${failure.reason}`} className="mono">{failure.key} — {failure.reason}</div>
                              ))}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )
              })}
          </div>
          {report.mods.filter((mod) => mod.status !== 'builtin' && mod.status !== 'disabled').length > 12 ? (
            <Button size="xs" variant="ghost" onClick={() => setShowMods((value) => !value)}>
              {showMods ? '收起模组明细' : `展开全部模组明细（${report.mods.length - report.counts.builtin - report.counts.disabled}）`}
            </Button>
          ) : null}
          {report.license ? (
            <div className="muted i18n-attribution">
              本报告使用了 CFPA 社区译文：{report.license}；来源 {report.sourceUrl ?? 'CFPAOrg/Minecraft-Mod-Language-Package'}。
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="i18n-section i18n-check">
        <div className="i18n-report__head">
          <h4>覆盖情况检查</h4>
          {check ? <Badge tone="outline">{formatTime(check.checkedAt)}</Badge> : <Badge tone="outline">尚未检查</Badge>}
        </div>
        {checkError ? <div className="nw-inline-error">{checkError.title}：{checkError.detail}</div> : null}
        {checking ? <div className="muted">正在读取模组语言文件与社区覆盖情况…</div> : null}
        {!checking && !check && !checkError ? (
          <div className="muted">
            {settings?.autoCheck
              ? '自动检查即将运行…'
              : '自动检查已关闭：点「立即检查」查看每个模组的汉化覆盖情况。'}
          </div>
        ) : null}
        {check ? (
          <>
            <div className="i18n-counts">
              <Badge tone="outline">共 {check.counts.total} 个</Badge>
              <Badge tone="success">已有汉化 {check.counts.builtin}</Badge>
              <Badge tone="success">社区覆盖完整 {check.counts.community}</Badge>
              <Badge tone="warning">待补全 {check.counts.needsMachine}</Badge>
              <Badge tone="outline">无文本 {check.counts.missing}</Badge>
              {check.counts.failed > 0 ? <Badge tone="danger">失败 {check.counts.failed}</Badge> : null}
              {check.counts.disabled > 0 ? <Badge tone="outline">已禁用 {check.counts.disabled}</Badge> : null}
            </div>
            {attentionMods.length === 0 ? (
              <div className="muted">没有需要机翻或解析失败的模组（已禁用与无文本模组见上方计数）。</div>
            ) : (
              <div className="i18n-check-list">
                {attentionMods.slice(0, showMods ? attentionMods.length : 20).map((mod) => (
                  <div className="i18n-check-row" key={mod.file}>
                    <strong>{mod.modName ?? mod.modId ?? mod.file}</strong>
                    <span className="muted mono">{mod.file}</span>
                    <Badge tone={mod.status === 'failed' ? 'danger' : mod.status === 'needs-machine' ? 'warning' : 'outline'}>
                      {CHECK_STATUS_LABEL[mod.status]}
                    </Badge>
                    <span className="muted">
                      {mod.totalKeys > 0 ? `社区 ${mod.communityKeys}/${mod.totalKeys} 条` : mod.reason ?? ''}
                    </span>
                  </div>
                ))}
              </div>
            )}
            {attentionMods.length > 20 ? (
              <Button size="xs" variant="ghost" onClick={() => setShowMods((value) => !value)}>
                {showMods ? '收起列表' : `展开全部 ${attentionMods.length} 个`}
              </Button>
            ) : null}
          </>
        ) : null}
      </section>
    </Card>
  )
}
