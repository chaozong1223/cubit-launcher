import crypto from 'node:crypto'
import http from 'node:http'

/**
 * Cubit lobby: a small meeting-point service for cross-network 6-character
 * room codes. It only stores room summaries, approval requests and hand-out
 * tickets; it never forwards Minecraft traffic and never logs tickets/secrets.
 *
 * Defaults match docs/15 §2.3. Runs without third-party dependencies.
 */

export interface LobbyLimits {
  maxBodyBytes: number
  roomTtlMs: number
  heartbeatTimeoutMs: number
  tombstoneMs: number
  requestTtlMs: number
  maxRooms: number
  maxPendingPerRoom: number
  maxJoinsPerRoomPerMinute: number
  maxRoomsPerIp: number
  buckets: Record<'resolve' | 'join' | 'register' | 'heartbeat' | 'other', { capacity: number; perMinute: number }>
  failureThreshold: number
  failureWindowMs: number
  failureBaseLockMs: number
  failureMaxLockMs: number
}

export const DEFAULT_LOBBY_LIMITS: LobbyLimits = {
  maxBodyBytes: 8 * 1024,
  roomTtlMs: 12 * 60 * 60 * 1000,
  heartbeatTimeoutMs: 60_000,
  tombstoneMs: 15 * 60 * 1000,
  requestTtlMs: 120_000,
  maxRooms: 1_000,
  maxPendingPerRoom: 10,
  maxJoinsPerRoomPerMinute: 20,
  maxRoomsPerIp: 3,
  buckets: {
    resolve: { capacity: 10, perMinute: 20 },
    join: { capacity: 6, perMinute: 10 },
    register: { capacity: 3, perMinute: 5 },
    heartbeat: { capacity: 6, perMinute: 6 },
    other: { capacity: 20, perMinute: 30 },
  },
  failureThreshold: 10,
  failureWindowMs: 5 * 60 * 1000,
  failureBaseLockMs: 60_000,
  failureMaxLockMs: 15 * 60 * 1000,
}

export interface LobbyLogger {
  info(message: string, fields?: Record<string, unknown>): void
  warn(message: string, fields?: Record<string, unknown>): void
}

export interface LobbyFailureInit {
  status: number
  code: string
  message: string
  retryAfterMs?: number
  host?: Record<string, unknown>
  details?: Record<string, unknown>
}

export class LobbyFailure extends Error {
  readonly status: number
  readonly code: string
  readonly retryAfterMs?: number
  readonly host?: Record<string, unknown>
  readonly details?: Record<string, unknown>

  constructor(init: LobbyFailureInit) {
    super(init.message)
    this.name = 'LobbyFailure'
    this.status = init.status
    this.code = init.code
    this.retryAfterMs = init.retryAfterMs
    this.host = init.host
    this.details = init.details
  }

  toBody(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.host ? { host: this.host } : {}),
      ...(this.details ? { details: this.details } : {}),
    }
  }
}

export interface LobbyRoomSummary {
  code: string
  hostName: string
  mcVersion: string
  loader: string
  loaderVersion?: string | null
  requiresApproval: boolean
  maxMembers: number
}

export interface LobbyJoinRequestView {
  id: string
  memberName: string
  mcVersion: string
  loader: string
  loaderVersion?: string | null
  createdAt: number
}

export interface LobbyRequestsResult {
  requests: LobbyJoinRequestView[]
  autoApprove: boolean
}

export interface LobbyJoinStatus {
  state: 'pending' | 'approved' | 'rejected' | 'expired'
  ticket?: string
  reason?: string
}

interface JoinRequest {
  id: string
  memberName: string
  mcVersion: string
  loader: string
  loaderVersion: string | null
  createdAt: number
  state: 'pending' | 'approved' | 'rejected' | 'expired'
  ticket?: string
}

interface RoomRecord {
  code: string
  registrationSecretHash: string
  ticket: string
  hostName: string
  mcVersion: string
  loader: string
  loaderVersion: string | null
  maxMembers: number
  autoApprove: boolean
  expiresAt: number
  createdAt: number
  lastHeartbeatAt: number
  registeredByIp: string
  requests: Map<string, JoinRequest>
  joinTimes: number[]
}

const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{6}$/
const HASH_PATTERN = /^[0-9a-f]{64}$/

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new LobbyFailure({ status: 400, code: 'BAD_REQUEST', message: '请求体必须是 JSON 对象' })
  }
  return value as Record<string, unknown>
}

function bad(message: string): never {
  throw new LobbyFailure({ status: 400, code: 'BAD_REQUEST', message })
}

function readString(
  record: Record<string, unknown>,
  name: string,
  options: { min?: number; max: number },
): string {
  const value = record[name]
  if (typeof value !== 'string') bad(`字段 ${name} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed.length < (options.min ?? 1) || trimmed.length > options.max) {
    bad(`字段 ${name} 长度无效`)
  }
  return trimmed
}

function readOptionalString(
  record: Record<string, unknown>,
  name: string,
  options: { min?: number; max: number },
): string | null {
  const value = record[name]
  if (value === undefined || value === null || value === '') return null
  return readString(record, name, options)
}

function readInt(record: Record<string, unknown>, name: string, min: number, max: number): number {
  const value = record[name]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    bad(`字段 ${name} 无效`)
  }
  return value
}

function readBool(record: Record<string, unknown>, name: string, fallback: boolean): boolean {
  const value = record[name]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') bad(`字段 ${name} 必须是布尔值`)
  return value
}

function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex')
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && crypto.timingSafeEqual(left, right)
}

interface BucketState {
  tokens: number
  updatedAt: number
}

interface FailureState {
  count: number
  windowStart: number
  lockUntil: number
  level: number
}

export interface LobbyStoreOptions {
  limits?: Partial<LobbyLimits>
  now?: () => number
}

export class LobbyStore {
  private readonly limits: LobbyLimits
  private readonly now: () => number
  private readonly rooms = new Map<string, RoomRecord>()
  private readonly tombstones = new Map<string, number>()
  private readonly buckets = new Map<string, BucketState>()
  private readonly failures = new Map<string, FailureState>()

  constructor(options: LobbyStoreOptions = {}) {
    this.limits = {
      ...DEFAULT_LOBBY_LIMITS,
      ...(options.limits ?? {}),
      buckets: { ...DEFAULT_LOBBY_LIMITS.buckets, ...(options.limits?.buckets ?? {}) },
    }
    this.now = options.now ?? Date.now
  }

  /** Test/diagnostics helper: active room count after pruning. */
  activeRooms(): number {
    this.prune(this.now())
    return this.rooms.size
  }

  private prune(now: number): void {
    for (const [code, room] of [...this.rooms]) {
      const stale =
        now - room.lastHeartbeatAt > this.limits.heartbeatTimeoutMs || now > room.expiresAt
      if (!stale) continue
      this.rooms.delete(code)
      this.tombstones.set(code, now + this.limits.tombstoneMs)
    }
    for (const [code, until] of [...this.tombstones]) {
      if (until <= now) this.tombstones.delete(code)
    }
    if (this.buckets.size > 10_000) {
      for (const [key, bucket] of [...this.buckets]) {
        if (now - bucket.updatedAt > 10 * 60_000) this.buckets.delete(key)
      }
    }
  }

  private takeBucket(ip: string, kind: keyof LobbyLimits['buckets']): void {
    const config = this.limits.buckets[kind]
    const now = this.now()
    const key = `${kind}:${ip}`
    let bucket = this.buckets.get(key)
    if (!bucket) {
      bucket = { tokens: config.capacity, updatedAt: now }
      this.buckets.set(key, bucket)
    } else {
      const elapsedMin = Math.max(0, now - bucket.updatedAt) / 60_000
      bucket.tokens = Math.min(config.capacity, bucket.tokens + elapsedMin * config.perMinute)
      bucket.updatedAt = now
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      return
    }
    const deficit = 1 - bucket.tokens
    const retryAfterMs = Math.max(250, Math.ceil((deficit / config.perMinute) * 60_000))
    throw new LobbyFailure({
      status: 429,
      code: 'LOBBY_RATE_LIMITED',
      message: '操作过于频繁，请稍后重试',
      retryAfterMs,
    })
  }

  private assertNotEnumerating(ip: string): void {
    const state = this.failures.get(ip)
    if (!state) return
    const now = this.now()
    if (state.lockUntil > now) {
      throw new LobbyFailure({
        status: 429,
        code: 'LOBBY_RATE_LIMITED',
        message: '请求过于频繁，请稍后重试',
        retryAfterMs: Math.max(250, state.lockUntil - now),
      })
    }
  }

  private noteUnknownCode(ip: string): void {
    const now = this.now()
    let state = this.failures.get(ip)
    if (!state) {
      state = { count: 0, windowStart: now, lockUntil: 0, level: 0 }
      this.failures.set(ip, state)
    }
    if (now - state.windowStart > this.limits.failureWindowMs) {
      state.count = 0
      state.windowStart = now
    }
    state.count += 1
    if (state.count >= this.limits.failureThreshold) {
      const lockMs = Math.min(
        this.limits.failureMaxLockMs,
        this.limits.failureBaseLockMs * 2 ** state.level,
      )
      state.lockUntil = now + lockMs
      state.level = Math.min(8, state.level + 1)
      state.count = 0
      state.windowStart = now
    }
  }

  private clearFailures(ip: string): void {
    this.failures.delete(ip)
  }

  private authenticate(codeRaw: string, secretRaw: string | null): RoomRecord {
    const code = String(codeRaw ?? '').toUpperCase()
    const now = this.now()
    this.prune(now)
    const room = this.rooms.get(code)
    if (!room) {
      if (this.tombstones.has(code)) {
        throw new LobbyFailure({ status: 410, code: 'ROOM_CLOSED', message: '房主已关闭房间' })
      }
      throw new LobbyFailure({ status: 404, code: 'ROOM_NOT_FOUND', message: '房间不存在或已关闭' })
    }
    if (!secretRaw || secretRaw.length < 16 || secretRaw.length > 128) {
      throw new LobbyFailure({ status: 401, code: 'AUTH_FAILED', message: '房主凭证无效' })
    }
    if (!sameHash(hashSecret(secretRaw), room.registrationSecretHash)) {
      throw new LobbyFailure({ status: 401, code: 'AUTH_FAILED', message: '房主凭证无效' })
    }
    return room
  }

  private hostSummary(room: RoomRecord): Record<string, unknown> {
    return {
      mcVersion: room.mcVersion,
      loader: room.loader,
      loaderVersion: room.loaderVersion,
    }
  }

  register(ip: string, rawBody: unknown): { ok: true; code: string; expiresAt: number } {
    const now = this.now()
    this.prune(now)
    this.takeBucket(ip, 'register')
    const body = asRecord(rawBody)
    const code = readString(body, 'code', { min: 6, max: 6 }).toUpperCase()
    if (!CODE_PATTERN.test(code)) bad('房间码格式无效')
    const registrationSecretHash = readString(body, 'registrationSecretHash', { min: 64, max: 64 }).toLowerCase()
    if (!HASH_PATTERN.test(registrationSecretHash)) bad('凭证哈希格式无效')
    const ticket = readString(body, 'ticket', { min: 8, max: 4096 })
    const hostName = readString(body, 'hostName', { max: 32 })
    const mcVersion = readString(body, 'mcVersion', { max: 64 })
    const loader = readString(body, 'loader', { max: 32 })
    const loaderVersion = readOptionalString(body, 'loaderVersion', { max: 64 })
    const maxMembers = readInt(body, 'maxMembers', 2, 8)
    const autoApprove = readBool(body, 'autoApprove', false)
    const expiresAt = readInt(body, 'expiresAt', now, now + this.limits.roomTtlMs + 5 * 60_000)
    if (expiresAt <= now) bad('房间过期时间无效')
    if (this.rooms.has(code) || this.tombstones.has(code)) {
      throw new LobbyFailure({ status: 409, code: 'CODE_TAKEN', message: '房间码已被占用，请重新创建房间' })
    }
    if (this.rooms.size >= this.limits.maxRooms) {
      throw new LobbyFailure({ status: 503, code: 'LOBBY_UNAVAILABLE', message: '大厅繁忙，请稍后重试' })
    }
    let activeForIp = 0
    for (const room of this.rooms.values()) {
      if (room.registeredByIp === ip) activeForIp += 1
    }
    if (activeForIp >= this.limits.maxRoomsPerIp) {
      throw new LobbyFailure({
        status: 429,
        code: 'LOBBY_RATE_LIMITED',
        message: '同一网络同时开房过多，请先关闭旧房间',
        retryAfterMs: 30_000,
      })
    }
    this.rooms.set(code, {
      code,
      registrationSecretHash,
      ticket,
      hostName,
      mcVersion,
      loader,
      loaderVersion,
      maxMembers,
      autoApprove,
      expiresAt,
      createdAt: now,
      lastHeartbeatAt: now,
      registeredByIp: ip,
      requests: new Map(),
      joinTimes: [],
    })
    return { ok: true, code, expiresAt }
  }

  heartbeat(
    ip: string,
    codeRaw: string,
    secretRaw: string | null,
    rawBody: unknown,
  ): { ok: true; expiresAt: number } {
    this.takeBucket(ip, 'heartbeat')
    const room = this.authenticate(codeRaw, secretRaw)
    const body = rawBody === undefined || rawBody === null ? {} : asRecord(rawBody)
    if (body.ticket !== undefined) {
      const ticket = readString(body, 'ticket', { min: 8, max: 4096 })
      room.ticket = ticket
    }
    if (body.expiresAt !== undefined) {
      const now = this.now()
      const expiresAt = readInt(body, 'expiresAt', now, now + this.limits.roomTtlMs + 5 * 60_000)
      if (expiresAt <= now) bad('房间过期时间无效')
      room.expiresAt = expiresAt
    }
    room.lastHeartbeatAt = this.now()
    return { ok: true, expiresAt: room.expiresAt }
  }

  close(ip: string, codeRaw: string, secretRaw: string | null): { ok: true } {
    this.takeBucket(ip, 'other')
    const room = this.authenticate(codeRaw, secretRaw)
    this.rooms.delete(room.code)
    this.tombstones.set(room.code, this.now() + this.limits.tombstoneMs)
    return { ok: true }
  }

  listRequests(ip: string, codeRaw: string, secretRaw: string | null): LobbyRequestsResult {
    this.takeBucket(ip, 'other')
    const room = this.authenticate(codeRaw, secretRaw)
    const now = this.now()
    const requests: LobbyJoinRequestView[] = []
    for (const request of room.requests.values()) {
      if (request.state !== 'pending') continue
      if (now - request.createdAt > this.limits.requestTtlMs) {
        request.state = 'expired'
        continue
      }
      requests.push({
        id: request.id,
        memberName: request.memberName,
        mcVersion: request.mcVersion,
        loader: request.loader,
        loaderVersion: request.loaderVersion,
        createdAt: request.createdAt,
      })
    }
    requests.sort((a, b) => a.createdAt - b.createdAt)
    return { requests, autoApprove: room.autoApprove }
  }

  decide(
    ip: string,
    codeRaw: string,
    secretRaw: string | null,
    requestId: string,
    rawBody: unknown,
  ): { ok: true } {
    this.takeBucket(ip, 'other')
    const room = this.authenticate(codeRaw, secretRaw)
    const body = asRecord(rawBody)
    if (typeof body.approve !== 'boolean') bad('字段 approve 必须是布尔值')
    const request = room.requests.get(requestId)
    if (!request) {
      throw new LobbyFailure({ status: 404, code: 'REQUEST_NOT_FOUND', message: '加入申请不存在或已处理' })
    }
    if (request.state !== 'pending') {
      throw new LobbyFailure({ status: 409, code: 'REQUEST_ALREADY_DECIDED', message: '加入申请已处理' })
    }
    if (body.approve) {
      request.state = 'approved'
      request.ticket = room.ticket
    } else {
      request.state = 'rejected'
      request.ticket = undefined
    }
    return { ok: true }
  }

  resolve(ip: string, rawBody: unknown): LobbyRoomSummary {
    const now = this.now()
    this.prune(now)
    this.takeBucket(ip, 'resolve')
    this.assertNotEnumerating(ip)
    const body = asRecord(rawBody)
    const code = String(body.code ?? '').trim().toUpperCase()
    const room = this.rooms.get(code)
    if (!room) {
      if (this.tombstones.has(code)) {
        throw new LobbyFailure({ status: 410, code: 'ROOM_CLOSED', message: '房主已关闭房间' })
      }
      this.noteUnknownCode(ip)
      throw new LobbyFailure({ status: 404, code: 'ROOM_NOT_FOUND', message: '房间不存在或已关闭' })
    }
    if (now - room.lastHeartbeatAt > this.limits.heartbeatTimeoutMs || now > room.expiresAt) {
      this.prune(now)
      throw new LobbyFailure({ status: 410, code: 'ROOM_CLOSED', message: '房主已关闭房间或房间已过期' })
    }
    this.clearFailures(ip)
    return {
      code: room.code,
      hostName: room.hostName,
      mcVersion: room.mcVersion,
      loader: room.loader,
      ...(room.loaderVersion ? { loaderVersion: room.loaderVersion } : {}),
      requiresApproval: !room.autoApprove,
      maxMembers: room.maxMembers,
    }
  }

  join(
    ip: string,
    codeRaw: string,
    rawBody: unknown,
  ): { state: 'pending' | 'approved'; requestId: string; ticket?: string } {
    const now = this.now()
    this.prune(now)
    this.takeBucket(ip, 'join')
    this.assertNotEnumerating(ip)
    const code = String(codeRaw ?? '').trim().toUpperCase()
    const body = asRecord(rawBody)
    const memberName = readString(body, 'memberName', { max: 32 })
    const mcVersion = readString(body, 'mcVersion', { max: 64 })
    const loader = readString(body, 'loader', { max: 32 })
    const loaderVersion = readOptionalString(body, 'loaderVersion', { max: 64 })
    const room = this.rooms.get(code)
    if (!room) {
      if (this.tombstones.has(code)) {
        throw new LobbyFailure({ status: 410, code: 'ROOM_CLOSED', message: '房主已关闭房间' })
      }
      this.noteUnknownCode(ip)
      throw new LobbyFailure({ status: 404, code: 'ROOM_NOT_FOUND', message: '房间不存在或已关闭' })
    }
    this.clearFailures(ip)
    const host = this.hostSummary(room)
    if (mcVersion !== room.mcVersion) {
      throw new LobbyFailure({
        status: 409,
        code: 'VERSION_MISMATCH',
        message: '双方游戏版本不一致，暂时不能加入',
        host,
      })
    }
    if (loader !== room.loader || (room.loaderVersion && loaderVersion && loaderVersion !== room.loaderVersion)) {
      throw new LobbyFailure({
        status: 409,
        code: 'LOADER_MISMATCH',
        message: '双方加载器不一致，暂时不能加入',
        host,
      })
    }
    room.joinTimes = room.joinTimes.filter((time) => now - time < 60_000)
    if (room.joinTimes.length >= this.limits.maxJoinsPerRoomPerMinute) {
      throw new LobbyFailure({
        status: 429,
        code: 'LOBBY_RATE_LIMITED',
        message: '该房间加入请求过多，请稍后重试',
        retryAfterMs: 60_000,
      })
    }
    room.joinTimes.push(now)
    let pending = 0
    for (const request of room.requests.values()) {
      if (request.state === 'pending' && now - request.createdAt <= this.limits.requestTtlMs) pending += 1
    }
    if (pending >= this.limits.maxPendingPerRoom) {
      throw new LobbyFailure({
        status: 429,
        code: 'LOBBY_RATE_LIMITED',
        message: '该房间待审批请求已满，请稍后重试',
        retryAfterMs: 30_000,
      })
    }
    const requestId = crypto.randomBytes(18).toString('base64url')
    const request: JoinRequest = {
      id: requestId,
      memberName,
      mcVersion,
      loader,
      loaderVersion,
      createdAt: now,
      state: room.autoApprove ? 'approved' : 'pending',
      ...(room.autoApprove ? { ticket: room.ticket } : {}),
    }
    room.requests.set(requestId, request)
    if (room.autoApprove) {
      // Ticket is handed out immediately; remove the intermediate request.
      const ticket = request.ticket
      room.requests.delete(requestId)
      return { state: 'approved', requestId, ticket }
    }
    return { state: 'pending', requestId }
  }

  joinStatus(ip: string, codeRaw: string, requestId: string): LobbyJoinStatus {
    const now = this.now()
    this.prune(now)
    this.takeBucket(ip, 'other')
    const code = String(codeRaw ?? '').trim().toUpperCase()
    const room = this.rooms.get(code)
    if (!room) {
      if (this.tombstones.has(code)) {
        throw new LobbyFailure({ status: 410, code: 'ROOM_CLOSED', message: '房主已关闭房间' })
      }
      throw new LobbyFailure({ status: 404, code: 'ROOM_NOT_FOUND', message: '房间不存在或已关闭' })
    }
    const request = room.requests.get(requestId)
    if (!request) {
      throw new LobbyFailure({ status: 404, code: 'REQUEST_NOT_FOUND', message: '加入申请不存在或已处理' })
    }
    if (request.state === 'pending' && now - request.createdAt > this.limits.requestTtlMs) {
      request.state = 'expired'
    }
    if (request.state === 'pending') return { state: 'pending' }
    if (request.state === 'approved') {
      const ticket = request.ticket ?? room.ticket
      room.requests.delete(requestId)
      return { state: 'approved', ticket }
    }
    if (request.state === 'rejected') {
      room.requests.delete(requestId)
      return { state: 'rejected', reason: '房主拒绝了加入申请' }
    }
    room.requests.delete(requestId)
    return { state: 'expired', reason: '加入申请已过期，请重新申请' }
  }
}

export interface LobbyServerOptions {
  host?: string
  port?: number
  now?: () => number
  limits?: Partial<LobbyLimits>
  log?: LobbyLogger
}

export interface LobbyServerHandle {
  server: http.Server
  store: LobbyStore
  listen(): Promise<{ host: string; port: number; url: string }>
  close(): Promise<void>
}

function readJsonBody(request: http.IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers['content-length'] ?? '0')
    if (Number.isFinite(declared) && declared > maxBytes) {
      request.resume()
      reject(new LobbyFailure({ status: 413, code: 'BODY_TOO_LARGE', message: '请求体过大' }))
      return
    }
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    request.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.length
      if (total > maxBytes) {
        settled = true
        request.resume()
        reject(new LobbyFailure({ status: 413, code: 'BODY_TOO_LARGE', message: '请求体过大' }))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      if (total === 0) {
        resolve(undefined)
        return
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new LobbyFailure({ status: 400, code: 'BAD_REQUEST', message: '请求体不是有效 JSON' }))
      }
    })
    request.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
  })
}

function sendJson(
  response: http.ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  })
  response.end(body)
}

function clientIp(request: http.IncomingMessage): string {
  const remote = request.socket.remoteAddress ?? 'unknown'
  const isLoopback =
    remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (isLoopback) {
    const forwarded = request.headers['x-forwarded-for']
    const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded
    if (raw) {
      const first = raw.split(',')[0]?.trim()
      if (first) return first
    }
  }
  return remote
}

function bearer(request: http.IncomingMessage): string | null {
  const value = request.headers.authorization
  if (!value) return null
  const match = /^Bearer\s+(.+)$/i.exec(value)
  return match?.[1]?.trim() ?? null
}

export function createLobbyServer(options: LobbyServerOptions = {}): LobbyServerHandle {
  const log = options.log ?? { info: () => undefined, warn: () => undefined }
  const store = new LobbyStore({
    ...(options.now ? { now: options.now } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
  })
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 8787
  const maxBodyBytes = options.limits?.maxBodyBytes ?? DEFAULT_LOBBY_LIMITS.maxBodyBytes

  const server = http.createServer((request, response) => {
    void (async () => {
      const method = request.method ?? 'GET'
      const url = new URL(request.url ?? '/', 'http://lobby.local')
      const pathname = url.pathname
      const ip = clientIp(request)
      try {
        if (method === 'OPTIONS') {
          sendJson(response, 404, { code: 'NOT_FOUND', message: 'not found' })
          return
        }
        if (method === 'POST' && pathname === '/v1/rooms') {
          const body = await readJsonBody(request, maxBodyBytes)
          sendJson(response, 201, store.register(ip, body))
          return
        }
        if (method === 'POST' && pathname === '/v1/rooms/resolve') {
          const body = await readJsonBody(request, maxBodyBytes)
          sendJson(response, 200, store.resolve(ip, body))
          return
        }
        const roomMatch = /^\/v1\/rooms\/([^/]+)(?:\/(.*))?$/.exec(pathname)
        if (!roomMatch) {
          sendJson(response, 404, { code: 'NOT_FOUND', message: 'not found' })
          return
        }
        const code = decodeURIComponent(roomMatch[1] ?? '')
        const rest = roomMatch[2] ?? ''
        if (rest === 'heartbeat' && method === 'POST') {
          const body = await readJsonBody(request, maxBodyBytes)
          sendJson(response, 200, store.heartbeat(ip, code, bearer(request), body))
          return
        }
        if (rest === 'requests' && method === 'GET') {
          sendJson(response, 200, store.listRequests(ip, code, bearer(request)))
          return
        }
        if (rest === 'requests' && method === 'POST') {
          const body = await readJsonBody(request, maxBodyBytes)
          void body
          sendJson(response, 404, { code: 'NOT_FOUND', message: 'not found' })
          return
        }
        const decideMatch = /^requests\/([^/]+)$/.exec(rest)
        if (decideMatch && method === 'POST') {
          const body = await readJsonBody(request, maxBodyBytes)
          sendJson(
            response,
            200,
            store.decide(ip, code, bearer(request), decodeURIComponent(decideMatch[1] ?? ''), body),
          )
          return
        }
        if (rest === '' && method === 'DELETE') {
          sendJson(response, 200, store.close(ip, code, bearer(request)))
          return
        }
        if (rest === 'join' && method === 'POST') {
          const body = await readJsonBody(request, maxBodyBytes)
          const result = store.join(ip, code, body)
          sendJson(response, result.state === 'pending' ? 202 : 200, result)
          return
        }
        const statusMatch = /^join\/([^/]+)$/.exec(rest)
        if (statusMatch && method === 'GET') {
          const result = store.joinStatus(ip, code, decodeURIComponent(statusMatch[1] ?? ''))
          sendJson(response, result.state === 'pending' ? 202 : 200, result)
          return
        }
        sendJson(response, 404, { code: 'NOT_FOUND', message: 'not found' })
      } catch (error) {
        if (error instanceof LobbyFailure) {
          sendJson(
            response,
            error.status,
            error.toBody(),
            error.retryAfterMs !== undefined
              ? { 'retry-after': String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))) }
              : {},
          )
          return
        }
        log.warn('lobby request failed', {
          method,
          route: pathname.replace(/\/[A-Z0-9]{6}(\/|$)/g, '/<code>$1'),
          message: error instanceof Error ? error.message : String(error),
        })
        sendJson(response, 500, { code: 'LOBBY_UNAVAILABLE', message: '大厅服务内部错误' })
      }
    })()
  })

  return {
    server,
    store,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.removeListener('error', reject)
          const address = server.address()
          const actualPort = typeof address === 'object' && address ? address.port : port
          const displayHost = host.includes(':') ? `[${host}]` : host
          resolve({ host, port: actualPort, url: `http://${displayHost}:${actualPort}` })
          log.info('lobby listening', { host, port: actualPort })
        })
      })
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
    },
  }
}
