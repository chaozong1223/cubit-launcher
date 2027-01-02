import { z } from 'zod'
import { defineContract } from './kernel'
import { ServerLoader } from './server'

/**
 * Link / multiplayer contract (docs/04 §8.2).
 *
 * The short `invite` code is only a display / LAN-discovery key (six-character
 * joins are LAN-only and carry no tunnel secret). The copyable capability is
 * the full `MCL1.<code>.<payload>.<sig>` ticket returned by `copyInvite`;
 * remote/cross-network joins require that ticket, and it must never be logged
 * or used as a React prop.
 */

export const LINK_ERROR_CODES = [
  'INVITE_INVALID',
  'INVITE_EXPIRED',
  'INVITE_INCOMPLETE',
  'TICKET_SIGNATURE_INVALID',
  'TICKET_MALFORMED',
  'ROOM_NOT_FOUND',
  'ROOM_FULL',
  'ROOM_CLOSED',
  'VERSION_MISMATCH',
  'LOADER_MISMATCH',
  'AUTH_FAILED',
  'HEARTBEAT_TIMEOUT',
  'NETWORK_UNREACHABLE',
  'HOST_LEFT',
  'TUNNEL_FAILED',
  'TUNNEL_DOWNLOAD_FAILED',
  'TUNNEL_HASH_MISMATCH',
  'TUNNEL_START_FAILED',
  'TUNNEL_PERMISSION_DENIED',
  'RELAY_UNAVAILABLE',
  'RELAY_REQUIRED',
  'PORT_MAPPING_REQUIRED',
  'FIREWALL_BLOCKED',
  'WORLD_NOT_FOUND',
  'LOBBY_UNAVAILABLE',
  'LOBBY_RATE_LIMITED',
  'JOIN_PENDING',
  'JOIN_REJECTED',
  'JOIN_EXPIRED',
  'ADMIN_REQUIRED',
  'LAUNCH_FAILED',
  'INTERNAL',
] as const

export type LinkErrorCode = (typeof LINK_ERROR_CODES)[number]

export const LINK_ERROR_MESSAGES: Record<LinkErrorCode, string> = {
  INVITE_INVALID: '邀请码不正确或已过期',
  INVITE_EXPIRED: '邀请码已过期，请让房主重新生成',
  INVITE_INCOMPLETE: '6 位短码仅限同一局域网；跨网联机请粘贴完整邀请码',
  TICKET_SIGNATURE_INVALID: '邀请码被修改，无法验证',
  TICKET_MALFORMED: '邀请码格式不正确',
  ROOM_NOT_FOUND: '房间不存在或已关闭',
  ROOM_FULL: '房间人数已满',
  ROOM_CLOSED: '房主已关闭房间',
  VERSION_MISMATCH: '双方游戏版本不一致，暂时不能加入',
  LOADER_MISMATCH: '双方加载器不一致，暂时不能加入',
  AUTH_FAILED: '无法验证房间身份',
  HEARTBEAT_TIMEOUT: '与房主失去连接，请重试',
  NETWORK_UNREACHABLE: '无法连接到房主，请检查网络',
  HOST_LEFT: '房主已离开',
  TUNNEL_FAILED: '联机组件未能启动，已退回直连',
  TUNNEL_DOWNLOAD_FAILED: '联机组件下载失败',
  TUNNEL_HASH_MISMATCH: '联机组件校验失败，已拒绝运行',
  TUNNEL_START_FAILED: '联机组件启动失败',
  TUNNEL_PERMISSION_DENIED: '该模式需要管理员权限',
  RELAY_UNAVAILABLE: '中继节点不可用',
  RELAY_REQUIRED: '当前网络无法直连，需要中继或手动映射',
  PORT_MAPPING_REQUIRED: '需要手动映射端口',
  FIREWALL_BLOCKED: 'Windows 防火墙可能拦截了 Java',
  WORLD_NOT_FOUND: '未检测到 LAN 世界，请在游戏内“对局域网开放”',
  LOBBY_UNAVAILABLE: '联机大厅暂时不可用，请改用同局域网短码或完整邀请码',
  LOBBY_RATE_LIMITED: '操作太频繁，请稍后重试',
  JOIN_PENDING: '已提交加入申请，等待房主同意',
  JOIN_REJECTED: '房主拒绝了加入申请',
  JOIN_EXPIRED: '加入申请已过期，请重新申请',
  ADMIN_REQUIRED: '此操作需要管理员权限',
  LAUNCH_FAILED: '启动游戏失败',
  INTERNAL: '联机模块内部错误',
}

export const RoomState = z.enum([
  'idle',
  'creating',
  'waiting',
  'connecting',
  'connected',
  'closing',
  'closed',
  'error',
])
export type RoomState = z.infer<typeof RoomState>

export const Transport = z.enum(['lan', 'p2p', 'relay', 'manual', 'none'])
export type Transport = z.infer<typeof Transport>

export const TunnelState = z.enum([
  'idle',
  'downloading',
  'starting',
  'up',
  'degraded',
  'failed',
  'stopped',
])
export type TunnelState = z.infer<typeof TunnelState>

export const RoomMemberSchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.enum(['host', 'member']),
  mcVersion: z.string(),
  loader: z.string(),
  /** Numeric RTT when known; the host itself is always 0. */
  pingMs: z.number().int().nonnegative().nullable(),
  /** False until the first PONG/STATS sample; UI can render `pingLabel`. */
  pingKnown: z.boolean().default(false),
  pingLabel: z.string().default('未知'),
  status: z.enum(['connected', 'reconnecting', 'disconnected', 'unknown']).default('connected'),
  path: z.enum(['direct', 'relay', 'unknown']),
})
export type RoomMember = z.infer<typeof RoomMemberSchema>

/** A Minecraft LAN world discovered on the local network (UDP 4445). */
export const LanWorldSchema = z.object({
  id: z.string(),
  motd: z.string(),
  host: z.string(),
  port: z.number().int().min(1).max(65535),
  lastSeen: z.number().int(),
  source: z.enum(['multicast', 'local-log']),
})
export type LanWorld = z.infer<typeof LanWorldSchema>

export const LanWorldsInputSchema = z.object({
  timeoutMs: z.number().int().min(200).max(10_000).default(1_500),
})
export type LanWorldsInput = z.infer<typeof LanWorldsInputSchema>

export const LanWorldsOutputSchema = z.object({
  worlds: z.array(LanWorldSchema),
  /** Human-readable reason when no world can be discovered. */
  reason: z.string().nullable().default(null),
})
export type LanWorldsOutput = z.infer<typeof LanWorldsOutputSchema>

export const JoinLanWorldInputSchema = z.object({
  worldId: z.string().min(1),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  instanceId: z.string().min(1),
  accountId: z.string().nullable().default(null),
})
export type JoinLanWorldInput = z.infer<typeof JoinLanWorldInputSchema>

export const WorldSchema = z.object({
  port: z.number().int().min(1).max(65535).nullable(),
  state: z.enum(['pending', 'open', 'closed']),
  address: z.string().nullable(),
})
export type WorldInfo = z.infer<typeof WorldSchema>

export const TunnelInfoSchema = z.object({
  state: TunnelState,
  version: z.string().nullable(),
  relay: z.boolean(),
})
export type TunnelInfo = z.infer<typeof TunnelInfoSchema>

export const LinkErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional(),
})
export type LinkErrorInfo = z.infer<typeof LinkErrorSchema>

export const RoomPortsSchema = z.object({
  control: z.number().int().nullable(),
  world: z.number().int().nullable(),
  peer: z.number().int().nullable(),
  localWorld: z.number().int().nullable(),
})
export type RoomPorts = z.infer<typeof RoomPortsSchema>

export const ManualGuideSchema = z.object({
  reason: z.string(),
  steps: z.array(z.string()),
})
export type ManualGuide = z.infer<typeof ManualGuideSchema>

export const RoomInfoSchema = z.object({
  code: z.string().length(6),
  invite: z.string().regex(/^MCL-[0-9A-HJKMNP-TV-Z]{6}$/),
  /** This client's actual role in the room; survives renderer remounts/reloads. */
  role: z.enum(['host', 'member']).nullable(),
  state: RoomState,
  transport: Transport,
  tunnel: TunnelInfoSchema,
  world: WorldSchema,
  ports: RoomPortsSchema,
  manual: ManualGuideSchema.nullable(),
  members: z.array(RoomMemberSchema),
  host: z.object({
    name: z.string(),
    mcVersion: z.string(),
    loader: z.string(),
    loaderVersion: z.string().nullable().optional(),
  }),
  maxMembers: z.number().int().min(2).max(8),
  expiresAt: z.number().int().nullable(),
  error: LinkErrorSchema.nullable(),
})
export type RoomInfo = z.infer<typeof RoomInfoSchema>

export const CreateRoomInputSchema = z.object({
  instanceId: z.string().min(1),
  transport: z.enum(['lan', 'auto']).default('auto'),
  /** Explicit consent to download/start the LGPL tunnel sidecar. */
  consentTunnel: z.boolean().default(false),
  /** Host opt-in: approve lobby join requests automatically (D3 default false). */
  autoApprove: z.boolean().default(false),
})
export type CreateRoomInput = z.infer<typeof CreateRoomInputSchema>

export const JoinRoomInputSchema = z.object({
  ticket: z.string().min(1).max(4096),
  instanceId: z.string().nullable().default(null),
})
export type JoinRoomInput = z.infer<typeof JoinRoomInputSchema>

export const EnterWorldInputSchema = z.object({
  instanceId: z.string().nullable().default(null),
  accountId: z.string().nullable().default(null),
})
export type EnterWorldInput = z.infer<typeof EnterWorldInputSchema>

export const CopyInviteOutputSchema = z.object({
  code: z.string().length(6),
  ticket: z.string(),
  expiresAt: z.number().int(),
})
export type CopyInviteOutput = z.infer<typeof CopyInviteOutputSchema>

export const SetWorldPortInputSchema = z.object({
  port: z.number().int().min(1).max(65535),
})
export type SetWorldPortInput = z.infer<typeof SetWorldPortInputSchema>

export const DiagnoseOutputSchema = z.object({ json: z.string() })
export type DiagnoseOutput = z.infer<typeof DiagnoseOutputSchema>

/**
 * Per-machine link settings (docs/12 §4-§5).
 *
 * The invite carries `effectivePublicIp` as its WAN endpoint. A probe is only a
 * guess — the peer may be behind CGNAT, may have no STUN answer, or the sidecar
 * CLI may fail — so the user can always type the address by hand and that value
 * wins. `detectedPublicIp` keeps the last probe result so the UI can show both.
 */
export const NetSettingsSchema = z.object({
  /** What the user typed; null means "use the probe". */
  manualPublicIp: z.string().nullable(),
  /** Last probe result; null when it never produced a usable address. */
  detectedPublicIp: z.string().nullable(),
  /** Address actually written into the invite (manual wins). */
  effectivePublicIp: z.string().nullable(),
  /** True when `effectivePublicIp` came from the user. */
  manual: z.boolean(),
  /** Whether the launcher may ask EasyTier / an IP echo service. */
  autoProbe: z.boolean(),
  relayPeers: z.array(z.string()).max(4),
  maxMembers: z.number().int().min(2).max(8),
  lanIp: z.string(),
  /** EasyTier peer port; only known while a host tunnel is up. */
  wanPort: z.number().int().nullable(),
  /** Why the last probe failed, for the settings page. */
  probeDetail: z.string().nullable(),
  /** Whether the host/member may query public relay discovery endpoints. */
  publicRelays: z.boolean().default(false),
  /** Send `--disable-p2p` to EasyTier so traffic stays on relays. */
  forceRelay: z.boolean().default(false),
  /** Last `UDP Stun Type` reported by EasyTier (Unknown/FullCone/...). */
  stunType: z.string().nullable().default(null),
  /** Lobby base URL; null/empty disables cross-network 6-digit codes. */
  lobbyBaseUrl: z.string().nullable().default(null),
})
export type NetSettings = z.infer<typeof NetSettingsSchema>

export const NetSettingsUpdateSchema = z.object({
  /** Empty string clears the override and falls back to the probe. */
  manualPublicIp: z.string().max(255).optional(),
  autoProbe: z.boolean().optional(),
  relayPeers: z.array(z.string().max(255)).max(4).optional(),
  publicRelays: z.boolean().optional(),
  forceRelay: z.boolean().optional(),
  lobbyBaseUrl: z.string().max(512).optional(),
})
export type NetSettingsUpdate = z.infer<typeof NetSettingsUpdateSchema>

export const PublicIpProbeSchema = z.object({
  ip: z.string().nullable(),
  detail: z.string(),
  stunType: z.string().nullable().optional(),
})
export type PublicIpProbe = z.infer<typeof PublicIpProbeSchema>

export const TestRelayInputSchema = z.object({
  peer: z.string().min(1).max(255),
})
export type TestRelayInput = z.infer<typeof TestRelayInputSchema>

export const TestRelayOutputSchema = z.object({
  ok: z.boolean(),
  /** TCP handshake time in ms; null when the connect failed. */
  rttMs: z.number().int().nullable(),
  detail: z.string(),
})
export type TestRelayOutput = z.infer<typeof TestRelayOutputSchema>

export const ShareServerInputSchema = z.object({
  /** The server's real listening port; members receive it through the control WELCOME. */
  port: z.number().int().min(1).max(65535),
  mcVersion: z.string().max(64).nullable().default(null),
  /** The server's real loader, so modded clients pass the version/loader check. */
  loader: ServerLoader.optional(),
  /** Optional loader build for version-precise matching; old callers omit it. */
  loaderVersion: z.string().max(64).nullable().optional(),
  /** Host opt-in for the lobby to auto-approve cross-network 6-digit joins. */
  autoApprove: z.boolean().optional(),
})
export type ShareServerInput = z.infer<typeof ShareServerInputSchema>

export const PreviewInviteInputSchema = z.object({ ticket: z.string().min(1).max(4096) })
export const PreviewInviteOutputSchema = z.object({
  code: z.string().length(6),
  host: z.object({
    name: z.string(),
    mcVersion: z.string(),
    loader: z.string(),
    loaderVersion: z.string().nullable().optional(),
  }),
  expiresAt: z.number().int(),
})
export type PreviewInviteInput = z.infer<typeof PreviewInviteInputSchema>
export type PreviewInviteOutput = z.infer<typeof PreviewInviteOutputSchema>

export const LobbyJoinRequestSchema = z.object({
  id: z.string().min(1),
  memberName: z.string(),
  mcVersion: z.string(),
  loader: z.string(),
  loaderVersion: z.string().nullable().optional(),
  createdAt: z.number().int(),
})
export type LobbyJoinRequest = z.infer<typeof LobbyJoinRequestSchema>

export const LobbyRequestsOutputSchema = z.object({
  requests: z.array(LobbyJoinRequestSchema),
  autoApprove: z.boolean().default(false),
})
export type LobbyRequestsOutput = z.infer<typeof LobbyRequestsOutputSchema>

export const LobbyJoinStatusOutputSchema = z.object({
  state: z.enum(['pending', 'approved', 'rejected', 'expired']),
  ticket: z.string().optional(),
  reason: z.string().optional(),
})
export type LobbyJoinStatusOutput = z.infer<typeof LobbyJoinStatusOutputSchema>

/**
 * Community relay candidates measured reachable from an Azure runner on
 * 2026-12-29 (docs/13 §7.2). They are only offered as one-click presets and
 * are never enabled or dialled unless the user adds them.
 */
export const RELAY_PRESET_PEERS = [
  'tcp://us01.225284.xyz:11010',
  'tcp://easytier.weiai.org.cn:11010',
  'tcp://183.230.36.171:11010',
  'tcp://et.basd1.de:11010',
] as const

export const contract = defineContract({
  id: 'net',
  methods: {
    create: { input: CreateRoomInputSchema, output: RoomInfoSchema },
    shareServer: { input: ShareServerInputSchema, output: RoomInfoSchema },
    join: { input: JoinRoomInputSchema, output: RoomInfoSchema },
    previewInvite: { input: PreviewInviteInputSchema, output: PreviewInviteOutputSchema },
    lobbyJoinStatus: {
      input: z.object({
        code: z.string().min(1).max(16),
        requestId: z.string().min(1).max(96),
      }),
      output: LobbyJoinStatusOutputSchema,
    },
    lobbyRequests: { input: z.void(), output: LobbyRequestsOutputSchema },
    approveJoin: {
      input: z.object({ requestId: z.string().min(1).max(96), approve: z.boolean() }),
      output: z.object({ ok: z.boolean() }),
    },
    leave: { input: z.void(), output: z.object({ ok: z.boolean() }) },
    status: { input: z.void(), output: RoomInfoSchema.nullable() },
    copyInvite: { input: z.void(), output: CopyInviteOutputSchema },
    setWorldPort: { input: SetWorldPortInputSchema, output: RoomInfoSchema },
    enterWorld: {
      input: EnterWorldInputSchema,
      output: z.object({
        sessionId: z.string(),
        server: z.object({ host: z.string(), port: z.number().int() }),
      }),
    },
    lanWorlds: { input: LanWorldsInputSchema, output: LanWorldsOutputSchema },
    joinLanWorld: {
      input: JoinLanWorldInputSchema,
      output: z.object({
        sessionId: z.string(),
        server: z.object({ host: z.string(), port: z.number().int() }),
      }),
    },
    diagnose: { input: z.void(), output: DiagnoseOutputSchema },
    settings: { input: z.void(), output: NetSettingsSchema },
    updateSettings: { input: NetSettingsUpdateSchema, output: NetSettingsSchema },
    probePublicIp: { input: z.void(), output: PublicIpProbeSchema },
    testRelay: { input: TestRelayInputSchema, output: TestRelayOutputSchema },
  },
  events: {
    state: {
      payload: z.object({
        state: RoomState,
        code: z.string().nullable(),
        error: LinkErrorSchema.nullable(),
      }),
    },
    members: { payload: z.array(RoomMemberSchema) },
    world: { payload: WorldSchema },
    error: { payload: LinkErrorSchema },
    lanWorlds: { payload: LanWorldsOutputSchema },
    lobbyRequests: { payload: LobbyRequestsOutputSchema },
  },
})

export const netContract = contract

/** Structural service interface for t10/UI wiring and other modules. */
export interface LinkService {
  create(input: CreateRoomInput): Promise<RoomInfo>
  join(input: JoinRoomInput): Promise<RoomInfo>
  previewInvite(input: PreviewInviteInput): PreviewInviteOutput
  lobbyJoinStatus(input: { code: string; requestId: string }): Promise<LobbyJoinStatusOutput>
  lobbyRequests(): LobbyRequestsOutput
  approveJoin(input: { requestId: string; approve: boolean }): Promise<{ ok: boolean }>
  leave(): Promise<{ ok: boolean }>
  status(): RoomInfo | null
  copyInvite(): Promise<CopyInviteOutput>
  setWorldPort(input: SetWorldPortInput): Promise<RoomInfo>
  enterWorld(input: EnterWorldInput): Promise<{
    sessionId: string
    server: { host: string; port: number }
  }>
  lanWorlds(input?: LanWorldsInput): Promise<LanWorldsOutput>
  joinLanWorld(input: JoinLanWorldInput): Promise<{
    sessionId: string
    server: { host: string; port: number }
  }>
  diagnose(): Promise<DiagnoseOutput>
  settings(): NetSettings
  updateSettings(input: NetSettingsUpdate): Promise<NetSettings>
  probePublicIp(): Promise<PublicIpProbe>
  testRelay(input: TestRelayInput): Promise<TestRelayOutput>
}
