import { useEffect, useMemo, useState } from 'react'
import type { CreateRoomInput, LanWorld, LanWorldsOutput, LobbyJoinRequest, RoomInfo, RoomMember, Transport } from '@shared/net'
import type { LaunchState } from '@shared/launch'
import { useBackend } from '../data/BackendContext'
import { describeError, type LaunchStatusEvent, type UiErrorInfo } from '../data/backend'
import { useAsync } from '../data/useAsync'
import { SdkPage } from './SdkPage'
import { useCurrentAccount } from '../data/useAccount'
import { navigate } from '../router'
import {
  Badge,
  Banner,
  Button,
  Card,
  DataStateNotice,
  EmptyState,
  Field,
  Input,
  PageHeader,
  PageSubNav,
  Segmented,
  Select,
  Skeleton,
  Switch,
  Tag,
  copyToClipboard,
} from '../ui'
import { Icon } from '../icons'

type Role = 'host' | 'member'

const ROLE_OPTIONS = [
  { value: 'host' as const, label: '我是房主' },
  { value: 'member' as const, label: '我是成员' },
]

const TRANSPORT_LABEL: Record<Transport, string> = {
  lan: '局域网直连',
  p2p: 'P2P 直连',
  relay: '中继',
  manual: '手动映射',
  none: '未建立',
}

function memberPath(path: RoomMember['path']): string {
  return path === 'direct' ? '直连' : path === 'relay' ? '中继' : '未知'
}

function memberStatusLabel(status: RoomMember['status']): string {
  if (status === 'connected') return '已连接'
  if (status === 'reconnecting') return '重连中'
  if (status === 'disconnected') return '已断线'
  return '未知'
}

function memberPingLabel(member: RoomMember): string {
  if (member.role === 'host') return '0 ms（房主）'
  if (!member.pingKnown) return member.pingLabel || '未知'
  return member.pingMs === null ? '未知' : `${member.pingMs} ms`
}

function TunnelBadge({ room }: { room: RoomInfo }) {
  const tunnel = room.tunnel
  const tone = tunnel.state === 'up' ? 'success' : tunnel.state === 'failed' ? 'danger' : tunnel.state === 'degraded' ? 'warning' : 'outline'
  return <Badge tone={tone} dot>{tunnel.state}{tunnel.relay ? ' · 中继' : ''}</Badge>
}

interface HostVersionInfo {
  name?: string
  mcVersion: string
  loader: string
  loaderVersion?: string | null
}

function hostVersionLabel(host: HostVersionInfo): string {
  return `${host.mcVersion} / ${host.loader}${host.loaderVersion ? ` ${host.loaderVersion}` : ''}`
}

/** True when the selected local instance does not satisfy the host's version. */
function hostNeedsInstall(
  instance: { mcVersion: string | null; loader: { type: string; version: string | null } } | null | undefined,
  host: HostVersionInfo,
): boolean {
  if (!instance) return false
  if (host.mcVersion && host.mcVersion !== 'unknown' && instance.mcVersion && instance.mcVersion !== host.mcVersion) {
    return true
  }
  if (host.loader && host.loader !== 'unknown' && host.loader !== 'vanilla' && instance.loader.type !== host.loader) {
    return true
  }
  if (
    host.loaderVersion &&
    host.loader !== 'vanilla' &&
    instance.loader.version &&
    instance.loader.version !== host.loaderVersion
  ) {
    return true
  }
  return false
}

function HostMismatchBanner({
  host,
  onDownload,
  onDismiss,
}: {
  host: HostVersionInfo
  onDownload: () => void
  onDismiss: () => void
}) {
  return (
    <Banner
      tone="warning"
      title="缺少房主端版本"
      actions={(
        <>
          <Button size="sm" variant="primary" icon="download" onClick={onDownload}>下载该版本</Button>
          <Button size="sm" variant="ghost" icon="close" onClick={onDismiss}>关闭</Button>
        </>
      )}
    >
      房主使用 Minecraft {host.mcVersion} · {host.loader}{host.loaderVersion ? ` ${host.loaderVersion}` : ''}，
      与当前所选实例不一致。请先到下载页安装对应版本（可预选 Minecraft 版本与加载器），完成后再回来输入房间码/邀请码。
    </Banner>
  )
}

function RoomView({ room, isHost, onCopyTicket, onCopyCode, onLeave, onEnter, busy, enterLabel, publicEndpoint, relayCount }: {
  room: RoomInfo
  isHost: boolean
  onCopyTicket: () => void
  onCopyCode: () => void
  onLeave: () => void
  onEnter: () => void
  busy: boolean
  enterLabel: string
  /** `publicIp:peerPort` actually written into the invite, when known. */
  publicEndpoint: string | null
  relayCount: number
}) {
  return (
    <>
      <Card className="room-card">
        <div className="room-head">
          <div>
            <div className="eyebrow">{isHost ? '房主视图' : '成员视图'}</div>
            <h2>{room.state === 'connected' ? '房间已连接' : room.state === 'waiting' ? '等待成员加入' : `房间 · ${room.state}`}</h2>
            <div className="room-head__sub">
              {TRANSPORT_LABEL[room.transport]} · 房主 {room.host.name} · {room.host.mcVersion} / {room.host.loader}{room.host.loaderVersion ? ` ${room.host.loaderVersion}` : ''}
            </div>
          </div>
          <div className="row gap-8"><TunnelBadge room={room} /><Badge tone={room.state === 'connected' ? 'success' : 'warning'}>{room.state}</Badge></div>
        </div>

        <div className="invite-box">
          <div>
            <div className="invite-box__label">6 位短码 · 仅同一局域网</div>
            <div className="invite-code">{room.code}</div>
            <div className="invite-box__hint">
              {isHost
                ? `同局域网好友在「加入房间」输入这 6 位码；跨网请复制完整邀请码（形如 MCL1.… · 有效期至 ${room.expiresAt ? new Date(room.expiresAt).toLocaleString('zh-CN') : '长期'}）`
                : '房主可把 6 位短码（同局域网）或完整邀请码（跨网）发给朋友。'}
            </div>
          </div>
          {isHost ? (
            <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
              <Button variant="secondary" icon="copy" onClick={onCopyCode}>复制 6 位短码</Button>
              <Button variant="primary" icon="copy" onClick={onCopyTicket}>复制完整邀请码</Button>
            </div>
          ) : null}
        </div>

        <div className="nw-room-meta">
          <span><Icon name="network" />隧道 <strong>{room.tunnel.state}</strong>{room.tunnel.version ? ` · ${room.tunnel.version}` : ''}</span>
          <span><Icon name="wifi" />世界端口 <strong>{room.world.port ?? '—'}</strong></span>
          <span><Icon name="activity" />控制端口 <strong>{room.ports.control ?? '—'}</strong></span>
          <span><Icon name="link" />最大成员 <strong>{room.maxMembers}</strong></span>
        </div>
        <div className="member-block">
          <div className="member-block__head">
            <h3>成员 <span className="muted">({room.members.length}/{room.maxMembers})</span></h3>
            <Badge tone="outline">{TRANSPORT_LABEL[room.transport]}</Badge>
          </div>
          {room.members.length === 0 ? (
            <EmptyState icon="user" title="还没有成员" description="把 6 位短码（同局域网）或完整邀请码（跨网）发给朋友；加入后会显示真实成员与网络信息。" />
          ) : (
            <div className="nw-member-list">
              {room.members.map((member) => (
                <div className="member-row" key={member.id}>
                  <span className="avatar avatar--sm" aria-hidden="true">{member.name.slice(0, 1).toUpperCase()}</span>
                  <span className="member-row__name">{member.name}{member.role === 'host' ? ' · 房主' : ''}</span>
                  <Tag>{member.mcVersion}</Tag>
                  <Tag>{member.loader}</Tag>
                  <span className="muted">{memberPingLabel(member)}</span>
                  <Badge tone={member.status === 'connected' ? 'success' : member.status === 'reconnecting' ? 'warning' : member.status === 'disconnected' ? 'danger' : 'outline'} dot>
                    {memberStatusLabel(member.status)}
                  </Badge>
                  <Badge tone={member.path === 'direct' ? 'success' : 'warning'}>{memberPath(member.path)}</Badge>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="banner banner--info" style={{ marginTop: 14 }}>
          <Icon name="info" />
          <div className="banner__body">
            <div className="banner__title">进服前请对局域网开放</div>
            <div>进入世界后按 Esc →「对局域网开放」；房间的世界端口 {room.world.port ? `为 ${room.world.port}` : '尚未检测到'}。</div>
          </div>
        </div>

        {room.error ? (
          <div className="nw-inline-error">联机返回错误：{room.error.message}（{room.error.code}{room.error.retryable ? ' · 可重试' : ''}）</div>
        ) : null}

        <div className="room-actions">
          <Button variant="primary" size="lg" icon="play" onClick={onEnter} loading={busy}>{enterLabel}</Button>
          {isHost ? (
            <Button variant="secondary" size="lg" icon="copy" onClick={onCopyTicket}>复制完整邀请码</Button>
          ) : null}
          <Button variant="danger-ghost" size="lg" icon="close" onClick={onLeave} disabled={busy}>关闭房间</Button>
        </div>
      </Card>

      <Card className="link-card" style={{ marginTop: 14 }}>
        <h3>端口与网络</h3>
        <div className="check-list">
          <div className="check-item"><Icon name="network" />世界端口<span className="value">{room.world.port ?? '—'}</span></div>
          <div className="check-item"><Icon name="activity" />控制端口<span className="value">{room.ports.control ?? '—'}</span></div>
          <div className="check-item"><Icon name="wifi" />本机世界端口<span className="value">{room.ports.localWorld ?? '—'}</span></div>
          <div className="check-item"><Icon name="link" />隧道版本<span className="value">{room.tunnel.version ?? '—'}</span></div>
          <div className="check-item"><Icon name="external" />公网端点<span className="value mono">{publicEndpoint ?? '未写入（只有局域网）'}</span></div>
          <div className="check-item"><Icon name="link" />中继<span className="value">{relayCount > 0 ? `已配置 ${relayCount} 个` : '未配置'}</span></div>
        </div>
        {!publicEndpoint && isHost ? (
          <div className="link-settings-note">
            完整邀请码目前只含局域网地址：坐同一路由器下能直接加入，跨网需要公网地址（端口映射）或中继。
            到「设置 → 联机」填写或让自动探测跑一次。
          </div>
        ) : null}
        {room.manual ? (
          <div className="nw-manual">
            <div className="nw-manual__title">需要手动映射：{room.manual.reason}</div>
            <ol>{room.manual.steps.map((step) => <li key={step}>{step}</li>)}</ol>
          </div>
        ) : null}
      </Card>
    </>
  )
}

function EnterWorldGuide({
  room,
  instanceName,
  accountLabel,
  premium,
  onClose,
}: {
  room: RoomInfo
  instanceName: string
  accountLabel: string
  premium: boolean
  onClose: () => void
}) {
  const [copied, setCopied] = useState(false)
  const steps = [
    '在游戏主菜单点击「多人游戏」',
    '进入「局域网世界」（LAN 世界）列表',
    `选择房主「${room.host.name}」的世界；如果还没看到，让房主按 Esc →「对局域网开放」并稍等刷新`,
  ]
  const text = [
    `使用 ${instanceName}（${accountLabel}）进入房主 ${room.host.name} 的世界：`,
    ...steps.map((step, index) => `${index + 1}. ${step}`),
    premium
      ? '说明：一键直连当前不可用，已改为启动游戏并手动进入多人菜单。'
      : '说明：离线/皮肤站账户不使用 --quickPlayMultiplayer 一键直连，避免原版「无效会话」错误。',
  ].join('\n')

  const copy = async () => {
    setCopied(await copyToClipboard(text))
  }

  return (
    <Card className="link-enter-guide">
      <div className="link-enter-guide__head">
        <div>
          <div className="eyebrow">游戏已启动 · 进入方式引导</div>
          <h3><Icon name="play" />进入房主的世界</h3>
          <p>
            {premium
              ? '一键直连不可用，已改为启动游戏后手动进入；请按下面步骤操作。'
              : `${accountLabel} 不支持原版一键直连；请按下面的步骤通过多人菜单进入，避免「登录失败：无效会话」。`}
          </p>
        </div>
        <Badge tone="success" dot>已启动</Badge>
      </div>
      <ol className="link-enter-guide__steps">
        {steps.map((step) => <li key={step}>{step}</li>)}
      </ol>
      <div className="link-enter-guide__foot">
        <span className="muted">世界端口：{room.world.port ?? '等待房主对局域网开放'}</span>
        <div className="row gap-8">
          <Button size="sm" variant="secondary" icon="copy" onClick={() => void copy()}>{copied ? '已复制步骤' : '复制步骤'}</Button>
          <Button size="sm" variant="ghost" icon="close" onClick={onClose}>关闭提示</Button>
        </div>
      </div>
    </Card>
  )
}

function LanWorldPanel({ instanceId, instanceName, premium, onStartGuided }: { instanceId: string | null; instanceName?: string; premium: boolean; onStartGuided?: () => void }) {
  const backend = useBackend()
  const [worlds, setWorlds] = useState<LanWorld[]>([])
  const [scanning, setScanning] = useState(false)
  const [joining, setJoining] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<UiErrorInfo | null>(null)

  useEffect(() => {
    const off = backend.link.subscribeLanWorlds((event: LanWorldsOutput) => setWorlds(event.worlds))
    return off
  }, [backend])

  const scan = async () => {
    setScanning(true)
    setError(null)
    setNotice(null)
    try {
      setWorlds((await backend.link.lanWorlds({ timeoutMs: 1500 })).worlds)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setScanning(false)
    }
  }

  const join = async (world: LanWorld) => {
    if (!instanceId) {
      setError({ kind: 'error', title: '没有目标实例', detail: '先选择要启动的实例，再加入局域网世界。', retryable: false })
      return
    }
    if (!premium) {
      setError(null)
      setNotice('离线/皮肤站账户不发起一键直连。正在启动游戏，请从「多人游戏 → 局域网世界」手动选择房主世界。')
      onStartGuided?.()
      return
    }
    setJoining(world.id)
    setError(null)
    setNotice(null)
    try {
      const result = await backend.link.joinLanWorld({
        worldId: world.id,
        host: world.host,
        port: world.port,
        instanceId,
        accountId: null,
      })
      setNotice(`已启动 ${instanceName ?? instanceId}，目标 ${result.server.host}:${result.server.port}；session ${result.sessionId.slice(0, 8)}。`)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setJoining(null)
    }
  }

  return (
    <Card className="link-card lan-world-card">
      <div className="lan-world-head">
        <div>
          <h3><Icon name="wifi" />发现局域网世界</h3>
          <p>来自 UDP 4445 与房主游戏日志；加入会直接启动当前实例并注入服务器地址。</p>
        </div>
        <Button size="sm" variant="secondary" icon="search" loading={scanning} onClick={() => void scan()}>扫描 LAN 世界</Button>
      </div>
      {notice ? <Banner tone="success">{notice}</Banner> : null}
      {error ? <div className="nw-inline-error">{error.title}：{error.detail}</div> : null}
      {worlds.length === 0 ? (
        <div className="lan-world-empty">
          <span>还没有发现 LAN 世界。让房主在游戏内「对局域网开放」，或点击扫描。</span>
        </div>
      ) : (
        <div className="lan-world-list">
          {worlds.map((world) => (
            <div className="lan-world-row" key={world.id}>
              <div className="lan-world-row__main">
                <strong>{world.motd || '未命名 LAN 世界'}</strong>
                <span className="mono">{world.host}:{world.port} · {world.source === 'local-log' ? '房主日志' : '组播发现'} · {new Date(world.lastSeen).toLocaleTimeString('zh-CN')}</span>
              </div>
              <Button
                size="sm"
                variant="primary"
                icon="play"
                loading={joining === world.id}
                disabled={!instanceId || Boolean(joining)}
                title={!instanceId ? '先选择实例' : '启动游戏并加入此 LAN 世界'}
                onClick={() => void join(world)}
              >
                一键加入
              </Button>
            </div>
          ))}
        </div>
      )}
      {!instanceId ? <div className="lan-world-hint">加入前需要可启动的实例；当前没有选择。</div> : null}
    </Card>
  )
}

export function LinkPage() {
  const backend = useBackend()
  const link = useAsync(() => backend.link.status(), [])
  const instances = useAsync(() => backend.instances.list(), [])
  const [role, setRole] = useState<Role>('host')
  const [instanceId, setInstanceId] = useState('')
  const [invite, setInvite] = useState('')
  const [consentTunnel, setConsentTunnel] = useState(false)
  const [transport, setTransport] = useState<'auto' | 'lan'>('auto')
  const [busy, setBusy] = useState(false)
  const [starting, setStarting] = useState(false)
  const [actionError, setActionError] = useState<UiErrorInfo | null>(null)
  const [copiedKind, setCopiedKind] = useState<'code' | 'ticket' | null>(null)
  const [strategyNotice, setStrategyNotice] = useState<string | null>(null)
  const [guideOpen, setGuideOpen] = useState(false)
  const [guideReady, setGuideReady] = useState(false)
  const [pendingHost, setPendingHost] = useState<HostVersionInfo | null>(null)
  const [autoApprove, setAutoApprove] = useState(false)
  const [lobbyPending, setLobbyPending] = useState<{
    code: string
    requestId: string
    host: HostVersionInfo
  } | null>(null)
  const [lobbyPendingNote, setLobbyPendingNote] = useState<string | null>(null)
  const [lobbyRequests, setLobbyRequests] = useState<LobbyJoinRequest[]>([])
  const [lobbyAutoApprove, setLobbyAutoApprove] = useState(false)
  const [decidingId, setDecidingId] = useState<string | null>(null)
  const auth = useCurrentAccount()

  const firstReady = useMemo(() => instances.data?.find((instance) => instance.state === 'ready') ?? null, [instances.data])
  const selectedInstance = instances.data?.find((instance) => instance.id === (instanceId || firstReady?.id)) ?? null
  const currentAccount = auth.data?.accounts.find((account) => account.id === auth.data?.selectedId) ?? auth.data?.accounts[0] ?? null
  const premium = currentAccount?.kind === 'microsoft'
  const accountLabel = currentAccount?.kind === 'microsoft'
    ? 'Microsoft 正版账户'
    : currentAccount?.kind === 'authlib'
      ? 'Authlib/皮肤站账户'
      : currentAccount
        ? '离线账户'
        : '未选择账户'
  const room = link.data
  // What the invite actually advertises: the net module's effective public
  // address plus the live tunnel peer port. Read from the real settings call.
  const netSettings = useAsync(() => backend.link.settings(), [])
  useEffect(() => {
    netSettings.reload()
  }, [room?.state, room?.transport, room?.role])
  const publicEndpoint =
    netSettings.data?.effectivePublicIp && room?.ports.peer
      ? `${netSettings.data.effectivePublicIp}:${room.ports.peer}`
      : null
  const relayCount = netSettings.data?.relayPeers.length ?? 0

  // Page-level secondary tabs: the two real networking surfaces on this page.
  const [section, setSection] = useState<'room' | 'lan' | 'sdk'>('room')
  const pending = link.status === 'not-wired' || link.status === 'error'
  const info = pending ? describeError(link.error) : null

  useEffect(() => {
    if (!room) return
    if (!instanceId && firstReady) setInstanceId(firstReady.id)
  }, [room, instanceId, firstReady])

  useEffect(() => {
    const offs = [
      backend.link.subscribeState(() => link.reload()),
      backend.link.subscribeMembers(() => link.reload()),
      backend.link.subscribeWorld(() => link.reload()),
      backend.link.subscribeError(() => link.reload()),
    ]
    return () => offs.forEach((off) => off())
  }, [backend, link.reload])

  // Host approval queue: subscribe to lobby poll events, then load the current
  // snapshot in case the room was already showing requests before mount.
  useEffect(() => {
    if (room?.role !== 'host') {
      setLobbyRequests([])
      setLobbyAutoApprove(false)
      return
    }
    let cancelled = false
    const off = backend.link.subscribeLobbyRequests((payload) => {
      setLobbyRequests(payload.requests)
      setLobbyAutoApprove(payload.autoApprove)
    })
    void backend.link.lobbyRequests().then((payload) => {
      if (cancelled) return
      setLobbyRequests(payload.requests)
      setLobbyAutoApprove(payload.autoApprove)
    }).catch(() => undefined)
    return () => {
      cancelled = true
      off()
    }
  }, [backend, room?.role, room?.code])

  // Cross-network 6-digit join: poll the lobby for the host's decision, then
  // dial the full ticket handed back on approval.
  useEffect(() => {
    const pending = lobbyPending
    if (!pending) return
    let cancelled = false
    let timer: number | null = null
    const applyJoinError = (cause: unknown) => {
      const err = cause as { details?: { host?: HostVersionInfo } } | null
      const host = err?.details?.host
      if (host && hostNeedsInstall(selectedInstance, host)) {
        setPendingHost(host)
      } else {
        setActionError(describeError(cause))
      }
    }
    const tick = async () => {
      try {
        const status = await backend.link.lobbyJoinStatus({ code: pending.code, requestId: pending.requestId })
        if (cancelled) return
        if (status.state === 'approved' && status.ticket) {
          cancelled = true
          setLobbyPending(null)
          setLobbyPendingNote(null)
          setBusy(true)
          try {
            const info = await backend.link.join({ ticket: status.ticket, instanceId: selectedInstance?.id ?? null })
            if (info.state === 'error' && info.error) {
              if (
                (info.error.code === 'VERSION_MISMATCH' || info.error.code === 'LOADER_MISMATCH') &&
                hostNeedsInstall(selectedInstance, info.host)
              ) {
                setPendingHost(info.host)
              } else {
                setActionError({
                  kind: 'error',
                  title: info.error.message,
                  detail: info.error.code,
                  code: info.error.code,
                  retryable: info.error.retryable,
                })
              }
            }
          } catch (cause) {
            applyJoinError(cause)
          } finally {
            setRole('member')
            setBusy(false)
            link.reload()
          }
          return
        }
        if (status.state === 'rejected' || status.state === 'expired') {
          cancelled = true
          setLobbyPending(null)
          setLobbyPendingNote(null)
          setActionError({
            kind: 'error',
            title: status.state === 'rejected' ? '房主拒绝了加入申请' : '加入申请已过期',
            detail:
              status.state === 'rejected'
                ? '房主拒绝了这次加入申请；可以联系房主后重新申请。'
                : '加入申请已过期，请重新输入 6 位房间码申请加入。',
            code: status.state === 'rejected' ? 'JOIN_REJECTED' : 'JOIN_EXPIRED',
            retryable: true,
          })
          return
        }
        setLobbyPendingNote(null)
      } catch (cause) {
        if (cancelled) return
        const code = (cause as { code?: string } | null)?.code
        if (code === 'JOIN_EXPIRED' || code === 'ROOM_NOT_FOUND' || code === 'ROOM_CLOSED') {
          cancelled = true
          setLobbyPending(null)
          setLobbyPendingNote(null)
          setActionError(describeError(cause))
          return
        }
        setLobbyPendingNote(
          code === 'LOBBY_RATE_LIMITED'
            ? '查询过于频繁，稍后自动重试…'
            : '暂时无法联系联机大厅，自动重试中…',
        )
      }
      if (!cancelled) timer = window.setTimeout(() => { void tick() }, 1200)
    }
    void tick()
    return () => {
      cancelled = true
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [lobbyPending?.code, lobbyPending?.requestId, selectedInstance?.id, backend, link.reload])

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setActionError(null)
    try {
      await fn()
      link.reload()
    } catch (cause) {
      setActionError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const create = () => {
    if (!selectedInstance) {
      setActionError({ kind: 'error', title: '需要先选择实例', detail: '开房需要实例的真实版本与加载器信息；当前没有可用实例。', retryable: false })
      return
    }
    setRole('host')
    const input: CreateRoomInput = { instanceId: selectedInstance.id, transport, consentTunnel, autoApprove }
    void run(() => backend.link.create(input))
  }

  const decideJoin = (requestId: string, approve: boolean) => {
    if (decidingId !== null) return
    setDecidingId(requestId)
    setActionError(null)
    void (async () => {
      try {
        await backend.link.approveJoin({ requestId, approve })
        setLobbyRequests((current) => current.filter((item) => item.id !== requestId))
      } catch (cause) {
        setActionError(describeError(cause))
      } finally {
        setDecidingId(null)
      }
    })()
  }

  const jumpToDownload = (host: HostVersionInfo) => {
    const params = new URLSearchParams()
    if (host.mcVersion && host.mcVersion !== 'unknown') params.set('mc', host.mcVersion)
    if (host.loader && host.loader !== 'unknown') params.set('loader', host.loader)
    if (host.loaderVersion) params.set('loaderVersion', host.loaderVersion)
    const query = params.toString()
    navigate(`/download${query ? `?${query}` : ''}`)
  }

  const join = () => {
    const ticket = invite.trim()
    if (!ticket) {
      setActionError({ kind: 'error', title: '房间码为空', detail: '同一局域网请输入 6 位短码（如 ABC123）；跨网请粘贴房主发来的完整邀请码（以 MCL1. 开头的一整段）。', retryable: false })
      return
    }
    if (busy || starting) return
    setBusy(true)
    setActionError(null)
    setPendingHost(null)
    void (async () => {
      try {
        // A full ticket can be verified locally before touching any tunnel.
        if (ticket.startsWith('MCL1.')) {
          const preview = await backend.link.previewInvite({ ticket })
          if (hostNeedsInstall(selectedInstance, preview.host)) {
            setPendingHost(preview.host)
            return
          }
        }
        const info = await backend.link.join({ ticket, instanceId: selectedInstance?.id ?? null })
        if (info.state === 'error' && info.error) {
          if (info.error.code === 'JOIN_PENDING') {
            const details = info.error.details as
              | { code?: string; requestId?: string; host?: HostVersionInfo }
              | undefined
            if (typeof details?.code === 'string' && typeof details.requestId === 'string' && details.host) {
              setLobbyPending({ code: details.code, requestId: details.requestId, host: details.host })
              setLobbyPendingNote(null)
              return
            }
          }
          if (
            (info.error.code === 'VERSION_MISMATCH' || info.error.code === 'LOADER_MISMATCH') &&
            hostNeedsInstall(selectedInstance, info.host)
          ) {
            setPendingHost(info.host)
          } else {
            setActionError({
              kind: 'error',
              title: info.error.message,
              detail: info.error.code,
              code: info.error.code,
              retryable: info.error.retryable,
            })
          }
        }
      } catch (cause) {
        const err = cause as {
          code?: string
          details?: { host?: HostVersionInfo; code?: string; requestId?: string }
        } | null
        if (
          err?.code === 'JOIN_PENDING' &&
          typeof err.details?.code === 'string' &&
          typeof err.details.requestId === 'string' &&
          err.details.host
        ) {
          setLobbyPending({ code: err.details.code, requestId: err.details.requestId, host: err.details.host })
          setLobbyPendingNote(null)
        } else {
          const host = err?.details?.host
          if (host && hostNeedsInstall(selectedInstance, host)) {
            setPendingHost(host)
          } else {
            setActionError(describeError(cause))
          }
        }
      } finally {
        setRole('member')
        setBusy(false)
        link.reload()
      }
    })()
  }

  const copyInvite = () => {
    void (async () => {
      try {
        const result = await backend.link.copyInvite()
        const ok = await copyToClipboard(result.ticket)
        setCopiedKind(ok ? 'ticket' : null)
        window.setTimeout(() => setCopiedKind(null), 1800)
      } catch (cause) {
        setActionError(describeError(cause))
      }
    })()
  }

  const copyShortCode = () => {
    if (!room) return
    void (async () => {
      const ok = await copyToClipboard(room.code)
      setCopiedKind(ok ? 'code' : null)
      window.setTimeout(() => setCopiedKind(null), 1800)
    })()
  }

  const waitForRunning = (instanceId: string): Promise<LaunchState> => new Promise((resolve, reject) => {
    let settled = false
    let off: () => void = () => undefined
    const finish = (state: LaunchState) => {
      if (settled) return
      settled = true
      off()
      if (state === 'running') resolve(state)
      else reject(new Error('游戏进程没有进入运行状态；请检查启动日志。'))
    }
    off = backend.launch.subscribeStatus((event: LaunchStatusEvent) => {
      if (event.instanceId !== instanceId) return
      if (event.state === 'running' || event.state === 'crashed' || event.state === 'exited') finish(event.state)
    })
    void backend.launch.status(instanceId).then((status) => {
      if (status.state === 'running' || status.state === 'crashed' || status.state === 'exited') finish(status.state)
    }).catch(() => undefined)
  })

  const startGuided = async (fallbackReason?: string) => {
    let instance = selectedInstance
    let account = currentAccount
    if (!instance) {
      const list = await backend.instances.list().catch(() => [])
      instance = list.find((item) => item.state === 'ready') ?? list[0] ?? null
      if (instance) setInstanceId(instance.id)
    }
    if (!account) {
      const state = await backend.auth.list().catch(() => null)
      account = state?.accounts.find((item) => item.id === state.selectedId) ?? state?.accounts[0] ?? null
    }
    if (!instance) {
      setActionError({ kind: 'error', title: '没有可启动实例', detail: '请先在联机页选择实例，或到实例页安装一个版本。', retryable: false })
      return
    }
    if (!account) {
      setActionError({ kind: 'error', title: '还没有启动账户', detail: '请先到「设置 → 账户」创建离线账户或登录正版账户。', retryable: false })
      return
    }
    setStarting(true)
    setActionError(null)
    setGuideOpen(false)
    setGuideReady(false)
    setStrategyNotice(fallbackReason ? `${fallbackReason}；正在改为启动游戏并引导进入多人菜单。` : null)
    try {
      const current = await backend.launch.status(instance.id)
      const alreadyStarting = current.state === 'precheck' || current.state === 'java' || current.state === 'args' || current.state === 'spawning'
      if (current.state !== 'running' && !alreadyStarting) {
        await backend.launch.start(instance.id, account.id)
      }
      const state = await waitForRunning(instance.id)
      if (state !== 'running') throw new Error('游戏未能进入运行状态')
      setGuideReady(true)
      setGuideOpen(true)
      setStrategyNotice(
        fallbackReason
          ? `${fallbackReason}；已启动游戏，请按步骤手动进入多人菜单。`
          : '游戏已启动。离线/皮肤站账户请按步骤进入多人菜单，不发起一键直连。',
      )
    } catch (cause) {
      const info = describeError(cause)
      setActionError(fallbackReason ? { ...info, detail: `${fallbackReason}；${info.detail}` } : info)
    } finally {
      setStarting(false)
    }
  }

  const enterWorld = () => {
    if (starting || busy) return
    if (!premium) {
      // Offline / Authlib accounts must not use --quickPlayMultiplayer: the
      // vanilla client rejects their session. Start normally and guide instead.
      void startGuided()
      return
    }
    setBusy(true)
    setActionError(null)
    void (async () => {
      try {
        await backend.link.enterWorld({ instanceId: selectedInstance?.id ?? null, accountId: currentAccount?.id ?? null })
        setGuideOpen(false)
        setGuideReady(false)
        setStrategyNotice('Microsoft 正版账户：已通过一键直连启动游戏并注入房间地址。')
      } catch (cause) {
        const info = describeError(cause)
        await startGuided(`一键直连不可用：${info.title}`)
      } finally {
        setBusy(false)
      }
    })()
  }

  return (
    <>
      <PageHeader
        title="联机"
        subtitle={room ? `房间 ${room.code} · ${room.state} · ${TRANSPORT_LABEL[room.transport]}` : '把朋友的设备组成虚拟局域网；房间与隧道状态来自 net 模块真实事件。'}
        actions={(
          <>
            <Badge tone={room ? 'success' : 'outline'} dot>{room ? room.state : '未加入房间'}</Badge>
            <Button variant="secondary" size="sm" onClick={() => navigate('/settings/link')}>联机设置</Button>
          </>
        )}
      />

      {info ? <DataStateNotice info={info} onRetry={link.reload} /> : null}

      <Banner
        tone={!currentAccount ? 'warning' : premium ? 'success' : 'info'}
        title={!currentAccount ? '还没有启动账户' : premium ? '进入方式：一键直连' : '进入方式：启动游戏 + 多人菜单引导'}
      >
        {!currentAccount
          ? '请先在「设置 → 账户」创建离线账户或登录 Microsoft 正版账户。'
          : premium
            ? 'Microsoft 正版账户可使用一键直连；若直连不可用，会自动回退到启动游戏并显示进入步骤。'
            : `${accountLabel} 不使用 --quickPlayMultiplayer 直连，避免原版「登录失败：无效会话」。启动游戏后会显示可复制的进世界步骤。`}
      </Banner>
      {strategyNotice ? <Banner tone="info">{strategyNotice}</Banner> : null}

      <div className="link-toolbar">
        {room ? <Badge tone="accent">当前房间 · {room.code}</Badge> : (
          <Segmented value={role} options={ROLE_OPTIONS} onChange={setRole} ariaLabel="房间角色" />
        )}
        <span className="link-toolbar__state">
          <span className={`status-dot status-dot--${room ? (room.state === 'connected' ? 'ok' : 'warn') : 'muted'}`} />
          {room ? `${room.members.length} 位成员 · ${TRANSPORT_LABEL[room.transport]}` : '尚未建立房间'}
        </span>
        <div className="toolbar__spacer" />
        {room ? <Button size="sm" variant="ghost" icon="refresh" onClick={link.reload}>刷新状态</Button> : null}
      </div>

      {link.status === 'loading' ? (
        <Card className="nw-loading"><Skeleton className="skeleton--title" style={{ width: '34%' }} /><Skeleton className="skeleton--text" style={{ width: '72%', marginTop: 12 }} /><Skeleton className="skeleton--block" style={{ height: 80, marginTop: 16 }} /></Card>
      ) : (
        <>
          <PageSubNav
            variant="tabs"
            label="联机页面导航"
            active={section}
            onChange={(key) => setSection(key as 'room' | 'lan' | 'sdk')}
            items={[
              { key: 'room', label: '房间', icon: 'link', count: room?.members.length },
              { key: 'lan', label: '局域网', icon: 'network' },
              { key: 'sdk', label: '联机 SDK', icon: 'terminal' },
            ]}
          />
          {section === 'sdk' ? (
            <div className="link-main" id="link-sdk">
              <SdkPage embedded />
            </div>
          ) : room ? (
            <div className="link-grid">
          <div className="link-main">
            {section === 'room' ? (
              <>
                {guideOpen ? (
                  <EnterWorldGuide
                    room={room}
                    instanceName={selectedInstance?.name ?? '当前实例'}
                    accountLabel={accountLabel}
                    premium={premium}
                    onClose={() => setGuideOpen(false)}
                  />
                ) : guideReady ? (
                  <Button size="sm" variant="secondary" icon="info" onClick={() => setGuideOpen(true)}>显示进世界步骤</Button>
                ) : null}
                <div id="link-room">
                  {pendingHost ? (
                    <HostMismatchBanner host={pendingHost} onDownload={() => jumpToDownload(pendingHost)} onDismiss={() => setPendingHost(null)} />
                  ) : null}
                  {room.role === 'host' && lobbyRequests.length > 0 ? (
                    <Card className="link-card link-lobby-requests">
                      <div className="room-head">
                        <div>
                          <h3>跨网加入申请 <Badge tone="warning">{lobbyRequests.length}</Badge></h3>
                          <div className="room-head__sub">
                            {lobbyAutoApprove
                              ? '已开启自动同意：版本匹配的申请会被大厅直接批准。'
                              : '来自联机大厅的 6 位房间码加入申请；同意后会向对方发放一次性完整邀请码。'}
                          </div>
                        </div>
                      </div>
                      <div className="lobby-request-list">
                        {lobbyRequests.map((request) => (
                          <div className="lobby-request-row" key={request.id}>
                            <div className="lobby-request-row__who">
                              <strong>{request.memberName || '玩家'}</strong>
                              <span className="muted">
                                {request.mcVersion} / {request.loader}{request.loaderVersion ? ` ${request.loaderVersion}` : ''}
                              </span>
                            </div>
                            <div className="row gap-8">
                              <Button
                                size="sm"
                                variant="primary"
                                loading={decidingId === request.id}
                                disabled={decidingId !== null}
                                onClick={() => decideJoin(request.id, true)}
                              >
                                同意
                              </Button>
                              <Button
                                size="sm"
                                variant="danger-ghost"
                                loading={decidingId === request.id}
                                disabled={decidingId !== null}
                                onClick={() => decideJoin(request.id, false)}
                              >
                                拒绝
                              </Button>
                            </div>
                          </div>
                        ))}
                      </div>
                    </Card>
                  ) : null}
                  <RoomView room={room} isHost={room.role ? room.role === 'host' : role === 'host'} onCopyTicket={copyInvite} onCopyCode={copyShortCode} onLeave={() => void run(() => backend.link.leave())} onEnter={enterWorld} busy={busy || starting} enterLabel={premium ? '启动游戏并进服' : '启动游戏并进入多人菜单'} publicEndpoint={publicEndpoint} relayCount={relayCount} />
                </div>
              </>
            ) : null}
            {section === 'lan' ? (
              <div id="link-lan">
                <LanWorldPanel instanceId={selectedInstance?.id ?? null} instanceName={selectedInstance?.name} premium={premium} onStartGuided={() => void startGuided()} />
              </div>
            ) : null}
            {copiedKind ? <div className="nw-copy-note"><Icon name="check" />{copiedKind === 'ticket' ? '完整邀请码已复制到剪贴板（跨网加入用，不会写入日志）。' : '6 位短码已复制到剪贴板（仅同一局域网加入用）。'}</div> : null}
            {actionError ? <div className="nw-inline-error">{actionError.title}：{actionError.detail}</div> : null}
          </div>
          <aside className="link-aside" id="link-info">
            <Card className="link-card">
              <h3>实例一致性</h3>
              <div className="check-list">
                <div className="check-item"><Icon name="lock" />游戏版本<span className="value">{room.host.mcVersion}</span></div>
                <div className="check-item"><Icon name="lock" />加载器<span className="value">{room.host.loader}{room.host.loaderVersion ? ` ${room.host.loaderVersion}` : ''}</span></div>
                <div className="check-item"><Icon name="coffee" />Java<span className="value">由 launch 预检</span></div>
              </div>
            </Card>
            <Card className="link-card">
              <h3>隧道状态</h3>
              <div className="info-list">
                <div className="info-row"><span className="info-row__label">状态</span><span className="info-row__value"><TunnelBadge room={room} /></span></div>
                <div className="info-row"><span className="info-row__label">EasyTier</span><span className="info-row__value mono">{room.tunnel.version ?? '—'}</span></div>
                <div className="info-row"><span className="info-row__label">当前经中继</span><span className="info-row__value">{room.tunnel.relay ? '是' : '否'}</span></div>
                <div className="info-row"><span className="info-row__label">中继节点</span><span className="info-row__value">{relayCount > 0 ? `${relayCount} 个` : '未配置'}</span></div>
                <div className="info-row"><span className="info-row__label">公网端点</span><span className="info-row__value mono">{publicEndpoint ?? '未写入'}</span></div>
              </div>
            </Card>
            <Card className="link-card">
              <h3>怎么玩</h3>
              <div className="steps">
                <div className="step"><span><strong>双方使用同一实例</strong>（版本/加载器一致）</span></div>
                <div className="step"><span><strong>房主创建房间</strong>，同局域网发 6 位短码，跨网发完整邀请码</span></div>
                <div className="step"><span><strong>成员加入后启动游戏</strong></span></div>
                <div className="step"><span><strong>房主对局域网开放</strong>，成员在多人游戏加入</span></div>
              </div>
            </Card>
          </aside>
        </div>
      ) : (
        <div className="link-grid">
          <div className="link-main">
            {section === 'room' ? (
            <Card className="room-card">
              <div className="room-head">
                <div>
                  <div className="eyebrow">{role === 'host' ? '房主视图' : '成员视图'}</div>
                  <h2>{role === 'host' ? '创建房间' : '加入房间'}</h2>
                  <div className="room-head__sub">
                    {role === 'host'
                      ? '选择真实实例后创建房间；隧道与成员状态来自 net 模块。'
                      : '粘贴房间码；加入前会校验版本与加载器。'}
                  </div>
                </div>
                <Badge tone="outline">{role === 'host' ? '未开房' : '未加入'}</Badge>
              </div>

              {role === 'host' ? (
                <>
                  <div className="form-grid" style={{ marginTop: 16 }}>
                    <Field label="实例" hint={instances.data ? '真实实例列表，来自 mc:instance:list' : '实例列表不可用'}>
                      <Select value={instanceId || firstReady?.id || ''} onChange={(event) => setInstanceId(event.target.value)} aria-label="开房实例" disabled={instances.status !== 'ready' || !instances.data?.length}>
                        <option value="">{instances.status === 'loading' ? '正在读取实例…' : instances.data?.length ? '选择一个实例' : '没有可用实例'}</option>
                        {instances.data?.filter((instance) => instance.state === 'ready').map((instance) => (
                          <option key={instance.id} value={instance.id}>{instance.name} · {instance.mcVersion ?? '版本未知'} · {instance.loader.type}</option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="连接方式" hint="自动优先局域网，必要时下载/启动隧道组件">
                      <Select value={transport} onChange={(event) => setTransport(event.target.value as 'auto' | 'lan')} aria-label="连接方式">
                        <option value="auto">自动选择</option>
                        <option value="lan">仅局域网</option>
                      </Select>
                    </Field>
                  </div>
                  <div className="setting-group" style={{ border: 0, padding: '10px 0' }}>
                    <div className="setting-group__text"><div className="setting-group__title">允许下载并启动联机隧道组件</div><div className="setting-group__desc">EasyTier (LGPL-3.0) 独立进程；需要你的明确同意。</div></div>
                    <div className="setting-control"><Switch checked={consentTunnel} onChange={setConsentTunnel} label="允许联机隧道组件" /></div>
                  </div>
                  {netSettings.data?.lobbyBaseUrl ? (
                    <div className="setting-group" style={{ border: 0, padding: '10px 0' }}>
                      <div className="setting-group__text">
                        <div className="setting-group__title">自动同意跨网加入请求（不推荐）</div>
                        <div className="setting-group__desc">
                          默认关闭：凭 6 位房间码跨网申请加入的人，每次都需要你在房间里点「同意」。
                          开启后，大厅会自动批准版本匹配的申请并直接发出完整邀请码；请只在受信任的小圈子内使用。
                        </div>
                      </div>
                      <div className="setting-control">
                        <Switch checked={autoApprove} onChange={setAutoApprove} label="自动同意跨网加入请求" />
                      </div>
                    </div>
                  ) : null}
                  {!instances.data?.length && instances.status === 'ready' ? (
                    <Banner tone="warning" title="还没有可用实例" actions={<Button size="sm" variant="secondary" onClick={() => navigate('/instances')}>管理实例</Button>}>
                      开房需要实例的版本与加载器信息。安装一个版本后再回来。
                    </Banner>
                  ) : null}
                  <div className="room-actions">
                    <Button variant="primary" size="lg" icon="link" onClick={create} loading={busy} disabled={!selectedInstance || instances.status !== 'ready'}>创建房间</Button>
                    <Button variant="secondary" size="lg" onClick={() => setRole('member')}>改用房间码加入</Button>
                  </div>
                </>
              ) : (
                <>
                  <div className="join-form" style={{ marginTop: 16 }}>
                    <Field
                      label="房间码 / 邀请码"
                      hint={netSettings.data?.lobbyBaseUrl
                        ? '同一局域网：6 位短码直接加入；跨网：6 位短码会提交给房主审批（需联机大厅），也可以直接粘贴完整邀请码（MCL1. 开头）'
                        : '同一局域网：输入 6 位短码（如 ABC123）；跨网：粘贴完整邀请码（以 MCL1. 开头的一整段）'}
                    >
                      <Input value={invite} onChange={(event) => setInvite(event.target.value)} placeholder="6 位短码（同局域网）或完整 MCL1 邀请码（跨网）" aria-label="房间码或邀请码" />
                    </Field>
                    <Button variant="primary" size="lg" icon="link" onClick={join} loading={busy} disabled={!invite.trim()}>加入房间</Button>
                  </div>
                  <div className="setting-group" style={{ border: 0, padding: '10px 0' }}>
                    <div className="setting-group__text"><div className="setting-group__title">加入后使用实例</div><div className="setting-group__desc">用于版本/加载器一致性检查；可选择不指定。</div></div>
                    <div className="setting-control">
                      <Select value={instanceId} onChange={(event) => setInstanceId(event.target.value)} aria-label="加入后使用实例" disabled={instances.status !== 'ready'}>
                        <option value="">不指定</option>
                        {instances.data?.filter((instance) => instance.state === 'ready').map((instance) => (
                          <option key={instance.id} value={instance.id}>{instance.name}</option>
                        ))}
                      </Select>
                    </div>
                  </div>
                  <div className="room-actions">
                    <Button variant="primary" size="lg" icon="link" onClick={join} loading={busy} disabled={!invite.trim()}>加入房间</Button>
                    <Button variant="secondary" size="lg" onClick={() => setRole('host')}>改为创建房间</Button>
                  </div>
                </>
              )}

              {pendingHost ? (
                <HostMismatchBanner host={pendingHost} onDownload={() => jumpToDownload(pendingHost)} onDismiss={() => setPendingHost(null)} />
              ) : null}
              {lobbyPending ? (
                <div className="lobby-pending-card">
                  <div className="lobby-pending-card__head">
                    <Badge tone="warning" dot>等待房主同意</Badge>
                    <span className="mono">房间 {lobbyPending.code}</span>
                  </div>
                  <div className="lobby-pending-card__body">
                    已向房主 {lobbyPending.host.name ?? '房主'}（{hostVersionLabel(lobbyPending.host)}）提交加入申请。
                    房主同意后这里会自动连接；请保持启动器打开。
                  </div>
                  {lobbyPendingNote ? <div className="muted">{lobbyPendingNote}</div> : null}
                  <div className="row gap-8">
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="close"
                      onClick={() => {
                        setLobbyPending(null)
                        setLobbyPendingNote(null)
                      }}
                    >
                      取消等待
                    </Button>
                  </div>
                </div>
              ) : null}
              {actionError ? <div className="nw-inline-error">{actionError.title}：{actionError.detail}</div> : null}
            </Card>
            ) : null}
            {section === 'lan' ? (
              <div id="link-lan">
                <LanWorldPanel instanceId={selectedInstance?.id ?? null} instanceName={selectedInstance?.name} premium={premium} onStartGuided={() => void startGuided()} />
              </div>
            ) : null}
          </div>

          <aside className="link-aside">
            <Card className="link-card">
              <h3>联机检查</h3>
              <div className="check-list">
                <div className="check-item"><Icon name="lock" />实例版本<span className="value">加入时校验</span></div>
                <div className="check-item"><Icon name="lock" />加载器<span className="value">加入时校验</span></div>
                <div className="check-item"><Icon name="network" />隧道<span className="value">{consentTunnel ? '已同意' : '未同意'}</span></div>
              </div>
            </Card>
            <Card className="link-card">
              <h3>怎么玩</h3>
              <div className="steps">
                <div className="step"><span><strong>双方使用同一实例</strong>（模组清单一致）</span></div>
                <div className="step"><span><strong>房主创建房间</strong>，把房间码发给朋友</span></div>
                <div className="step"><span><strong>成员加入后启动游戏</strong></span></div>
                <div className="step"><span><strong>房主对局域网开放</strong>，成员在多人游戏加入</span></div>
              </div>
            </Card>
          </aside>
        </div>
          )}
        </>
      )}
    </>
  )
}
