/**
 * HTTP client for the optional Cubit lobby (see services/lobby/README.md).
 *
 * The lobby is only a meeting point: it stores room summaries, approval
 * requests and hands out the host's signed MCL1 ticket. Game traffic never
 * passes through it. All calls are disabled unless the user configures a
 * lobbyBaseUrl in "设置 → 联机".
 */

export interface LobbyErrorInit {
  code: string
  message: string
  status: number
  retryAfterMs?: number
  host?: Record<string, unknown>
  details?: Record<string, unknown>
}

export class LobbyError extends Error {
  readonly code: string
  readonly status: number
  readonly retryAfterMs?: number
  readonly host?: Record<string, unknown>
  readonly details?: Record<string, unknown>

  constructor(init: LobbyErrorInit) {
    super(init.message)
    this.name = 'LobbyError'
    this.code = init.code
    this.status = init.status
    this.retryAfterMs = init.retryAfterMs
    this.host = init.host
    this.details = init.details
  }
}

export interface LobbyJoinRequest {
  id: string
  memberName: string
  mcVersion: string
  loader: string
  loaderVersion?: string | null
  createdAt: number
}

export interface LobbyRequestsResult {
  requests: LobbyJoinRequest[]
  autoApprove: boolean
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

export interface LobbyJoinResponse {
  state: 'pending' | 'approved'
  requestId: string
  ticket?: string
}

export interface LobbyJoinStatusResponse {
  state: 'pending' | 'approved' | 'rejected' | 'expired'
  ticket?: string
  reason?: string
}

export interface LobbyRegisterInput {
  code: string
  registrationSecretHash: string
  ticket: string
  hostName: string
  mcVersion: string
  loader: string
  loaderVersion?: string | null
  maxMembers: number
  autoApprove: boolean
  expiresAt: number
}

export interface LobbyJoinInput {
  memberName: string
  mcVersion: string
  loader: string
  loaderVersion?: string | null
}

export interface LobbyClientLike {
  registerRoom(input: LobbyRegisterInput): Promise<{ ok: true; code: string; expiresAt: number }>
  heartbeat(
    code: string,
    secret: string,
    input: { ticket?: string; expiresAt?: number },
  ): Promise<{ ok: true; expiresAt: number }>
  closeRoom(code: string, secret: string): Promise<{ ok: true }>
  listRequests(code: string, secret: string): Promise<LobbyRequestsResult>
  decideRequest(code: string, secret: string, requestId: string, approve: boolean): Promise<{ ok: true }>
  resolve(code: string): Promise<LobbyRoomSummary>
  join(code: string, input: LobbyJoinInput): Promise<LobbyJoinResponse>
  joinStatus(code: string, requestId: string): Promise<LobbyJoinStatusResponse>
}

export interface LobbyClientOptions {
  baseUrl: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export class LobbyClient implements LobbyClientLike {
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: LobbyClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
    this.timeoutMs = options.timeoutMs ?? 8_000
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    body: unknown,
    options: { auth?: string } = {},
  ): Promise<{ status: number; data: T }> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(options.auth ? { authorization: `Bearer ${options.auth}` } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      })
    } catch (error) {
      const aborted = error instanceof Error && error.name === 'AbortError'
      throw new LobbyError({
        code: 'LOBBY_UNAVAILABLE',
        status: 0,
        message: aborted
          ? '大厅请求超时'
          : `大厅服务不可用：${error instanceof Error ? error.message : String(error)}`,
      })
    } finally {
      clearTimeout(timer)
    }
    const text = await response.text()
    let parsed: unknown = null
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = null
      }
    }
    if (!response.ok) {
      const record = isRecord(parsed) ? parsed : {}
      const retryHeader = Number(response.headers.get('retry-after') ?? '')
      const retryAfterMs =
        typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs)
          ? record.retryAfterMs
          : Number.isFinite(retryHeader) && retryHeader > 0
            ? retryHeader * 1000
            : undefined
      throw new LobbyError({
        code: typeof record.code === 'string' ? record.code : 'LOBBY_UNAVAILABLE',
        message:
          typeof record.message === 'string' && record.message.length > 0
            ? record.message
            : `大厅返回 HTTP ${response.status}`,
        status: response.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        ...(isRecord(record.host) ? { host: record.host } : {}),
        ...(isRecord(record.details) ? { details: record.details } : {}),
      })
    }
    if (parsed === null || !isRecord(parsed)) {
      throw new LobbyError({ code: 'LOBBY_UNAVAILABLE', status: response.status, message: '大厅响应格式无效' })
    }
    return { status: response.status, data: parsed as T }
  }

  registerRoom(input: LobbyRegisterInput): Promise<{ ok: true; code: string; expiresAt: number }> {
    return this.request<{ ok: true; code: string; expiresAt: number }>('POST', '/v1/rooms', input)
      .then((result) => result.data)
  }

  async heartbeat(
    code: string,
    secret: string,
    input: { ticket?: string; expiresAt?: number },
  ): Promise<{ ok: true; expiresAt: number }> {
    const result = await this.request<{ ok: true; expiresAt: number }>(
      'POST',
      `/v1/rooms/${encodeURIComponent(code)}/heartbeat`,
      input,
      { auth: secret },
    )
    return result.data
  }

  async closeRoom(code: string, secret: string): Promise<{ ok: true }> {
    const result = await this.request<{ ok: true }>(
      'DELETE',
      `/v1/rooms/${encodeURIComponent(code)}`,
      undefined,
      { auth: secret },
    )
    return result.data
  }

  async listRequests(code: string, secret: string): Promise<LobbyRequestsResult> {
    const result = await this.request<LobbyRequestsResult>(
      'GET',
      `/v1/rooms/${encodeURIComponent(code)}/requests`,
      undefined,
      { auth: secret },
    )
    return {
      requests: Array.isArray(result.data.requests) ? result.data.requests : [],
      autoApprove: result.data.autoApprove === true,
    }
  }

  async decideRequest(
    code: string,
    secret: string,
    requestId: string,
    approve: boolean,
  ): Promise<{ ok: true }> {
    const result = await this.request<{ ok: true }>(
      'POST',
      `/v1/rooms/${encodeURIComponent(code)}/requests/${encodeURIComponent(requestId)}`,
      { approve },
      { auth: secret },
    )
    return result.data
  }

  async resolve(code: string): Promise<LobbyRoomSummary> {
    const result = await this.request<LobbyRoomSummary>('POST', '/v1/rooms/resolve', { code })
    return result.data
  }

  async join(code: string, input: LobbyJoinInput): Promise<LobbyJoinResponse> {
    const result = await this.request<LobbyJoinResponse>(
      'POST',
      `/v1/rooms/${encodeURIComponent(code)}/join`,
      input,
    )
    return result.data
  }

  async joinStatus(code: string, requestId: string): Promise<LobbyJoinStatusResponse> {
    const result = await this.request<LobbyJoinStatusResponse>(
      'GET',
      `/v1/rooms/${encodeURIComponent(code)}/join/${encodeURIComponent(requestId)}`,
      undefined,
    )
    return result.data
  }
}
