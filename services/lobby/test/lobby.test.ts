import crypto from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createLobbyServer, type LobbyLimits, type LobbyServerHandle } from '../src/server.ts'

const servers: LobbyServerHandle[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
})

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

async function start(options: {
  now?: () => number
  limits?: Partial<LobbyLimits>
} = {}): Promise<{ lobby: LobbyServerHandle; url: string }> {
  const lobby = createLobbyServer({
    host: '127.0.0.1',
    port: 0,
    ...(options.now ? { now: options.now } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
  })
  servers.push(lobby)
  const address = await lobby.listen()
  return { lobby, url: address.url }
}

async function post(
  url: string,
  path: string,
  body: unknown,
  token?: string,
): Promise<{ status: number; headers: Headers; json: any }> {
  const response = await fetch(`${url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, headers: response.headers, json: await response.json() }
}

function roomBody(secret: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    code: 'ABC123',
    registrationSecretHash: sha256(secret),
    ticket: 'MCL1.ABC123.payload.signature',
    hostName: 'host',
    mcVersion: '1.21.1',
    loader: 'neoforge',
    loaderVersion: '21.1.268',
    maxMembers: 4,
    autoApprove: false,
    expiresAt: Date.now() + 60 * 60 * 1000,
    ...overrides,
  }
}

describe('lobby HTTP service', () => {
  it('runs the approval flow: resolve -> pending -> approve -> one-time ticket -> closed tombstone', async () => {
    const now = Date.now()
    const { url } = await start({ now: () => now })
    const secret = 'reg-secret-0123456789abcdef'
    const registered = await post(url, '/v1/rooms', roomBody(secret, { expiresAt: now + 3600_000 }))
    expect(registered.status).toBe(201)
    expect(registered.json).toMatchObject({ ok: true, code: 'ABC123' })

    const resolved = await post(url, '/v1/rooms/resolve', { code: 'ABC123' })
    expect(resolved.status).toBe(200)
    expect(resolved.json).toMatchObject({
      hostName: 'host',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
      requiresApproval: true,
    })
    expect(JSON.stringify(resolved.json)).not.toContain(secret)
    expect(JSON.stringify(resolved.json)).not.toContain('MCL1.')

    const joined = await post(url, '/v1/rooms/ABC123/join', {
      memberName: '玩家',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
    })
    expect(joined.status).toBe(202)
    expect(joined.json.state).toBe('pending')
    const requestId = joined.json.requestId as string

    const pending = await fetch(`${url}/v1/rooms/ABC123/join/${requestId}`)
    expect(pending.status).toBe(202)
    expect(((await pending.json()) as any).state).toBe('pending')

    // No Bearer secret -> rejected and no leak of queue contents.
    const unauth = await fetch(`${url}/v1/rooms/ABC123/requests`)
    expect(unauth.status).toBe(401)

    const list = await fetch(`${url}/v1/rooms/ABC123/requests`, {
      headers: { authorization: `Bearer ${secret}` },
    })
    expect(list.status).toBe(200)
    const listJson = (await list.json()) as any
    expect(listJson.requests.map((entry: any) => entry.id)).toEqual([requestId])
    expect(listJson.requests[0]).toMatchObject({ memberName: '玩家', mcVersion: '1.21.1' })

    const approved = await post(
      url,
      `/v1/rooms/ABC123/requests/${requestId}`,
      { approve: true },
      secret,
    )
    expect(approved.status).toBe(200)

    const done = await fetch(`${url}/v1/rooms/ABC123/join/${requestId}`)
    expect(done.status).toBe(200)
    const doneJson = (await done.json()) as any
    expect(doneJson.state).toBe('approved')
    expect(doneJson.ticket).toBe('MCL1.ABC123.payload.signature')

    // The approved ticket is handed out once.
    const again = await fetch(`${url}/v1/rooms/ABC123/join/${requestId}`)
    expect(again.status).toBe(404)

    const closed = await fetch(`${url}/v1/rooms/ABC123`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${secret}` },
    })
    expect(closed.status).toBe(200)

    const afterClose = await post(url, '/v1/rooms/resolve', { code: 'ABC123' })
    expect(afterClose.status).toBe(410)
    expect(afterClose.json.code).toBe('ROOM_CLOSED')

    const joinAfterClose = await post(url, '/v1/rooms/ABC123/join', {
      memberName: '玩家',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
    })
    expect(joinAfterClose.status).toBe(410)
    expect(joinAfterClose.json.code).toBe('ROOM_CLOSED')
  })

  it('auto-approves when the host opted in and reports host details on mismatches', async () => {
    const { url } = await start()
    const secret = 'auto-secret-0123456789abcdef'
    const registered = await post(
      url,
      '/v1/rooms',
      roomBody(secret, { autoApprove: true, expiresAt: Date.now() + 3600_000 }),
    )
    expect(registered.status).toBe(201)

    const badMc = await post(url, '/v1/rooms/ABC123/join', {
      memberName: '玩家',
      mcVersion: '1.20.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
    })
    expect(badMc.status).toBe(409)
    expect(badMc.json).toMatchObject({
      code: 'VERSION_MISMATCH',
      host: { mcVersion: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.268' },
    })

    const badLoaderVersion = await post(url, '/v1/rooms/ABC123/join', {
      memberName: '玩家',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.267',
    })
    expect(badLoaderVersion.status).toBe(409)
    expect(badLoaderVersion.json.code).toBe('LOADER_MISMATCH')
    expect(badLoaderVersion.json.host.loaderVersion).toBe('21.1.268')

    // Legacy member without loaderVersion is accepted when MC and loader type match.
    const auto = await post(url, '/v1/rooms/ABC123/join', {
      memberName: '玩家',
      mcVersion: '1.21.1',
      loader: 'neoforge',
    })
    expect(auto.status).toBe(200)
    expect(auto.json).toMatchObject({ state: 'approved', ticket: 'MCL1.ABC123.payload.signature' })
    expect(typeof auto.json.requestId).toBe('string')
  })

  it('rejects/expires requests and reports their state without issuing a ticket', async () => {
    let now = Date.now()
    const { url } = await start({ now: () => now, limits: { heartbeatTimeoutMs: 600_000 } })
    const secret = 'reject-secret-0123456789abcdef'
    await post(url, '/v1/rooms', roomBody(secret, { expiresAt: now + 3600_000 }))
    const first = await post(url, '/v1/rooms/ABC123/join', {
      memberName: 'a', mcVersion: '1.21.1', loader: 'neoforge',
    })
    const second = await post(url, '/v1/rooms/ABC123/join', {
      memberName: 'b', mcVersion: '1.21.1', loader: 'neoforge',
    })
    expect(first.status).toBe(202)
    expect(second.status).toBe(202)

    await post(url, `/v1/rooms/ABC123/requests/${first.json.requestId}`, { approve: false }, secret)
    const rejected = await fetch(`${url}/v1/rooms/ABC123/join/${first.json.requestId}`)
    expect(rejected.status).toBe(200)
    expect(((await rejected.json()) as any).state).toBe('rejected')

    now += 130_000
    const expired = await fetch(`${url}/v1/rooms/ABC123/join/${second.json.requestId}`)
    expect(expired.status).toBe(200)
    const expiredJson = (await expired.json()) as any
    expect(expiredJson.state).toBe('expired')
    expect(expiredJson.ticket).toBeUndefined()
  })

  it('rate limits per IP and locks out unknown-code enumeration with backoff', async () => {
    let now = Date.now()
    const { url } = await start({
      now: () => now,
      limits: { failureThreshold: 3, failureBaseLockMs: 500, failureMaxLockMs: 2_000 },
    })
    const secret = 'rate-secret-0123456789abcdef'
    await post(url, '/v1/rooms', roomBody(secret, { expiresAt: now + 3600_000 }))

    for (let i = 0; i < 3; i += 1) {
      const unknown = await post(url, '/v1/rooms/resolve', { code: 'ZZZZZZ' })
      expect(unknown.status).toBe(404)
    }
    // Locked out even for a real room now (429 + retryAfterMs + Retry-After).
    const locked = await post(url, '/v1/rooms/resolve', { code: 'ABC123' })
    expect(locked.status).toBe(429)
    expect(locked.json.code).toBe('LOBBY_RATE_LIMITED')
    expect(locked.json.retryAfterMs).toBeGreaterThan(0)
    expect(locked.headers.get('retry-after')).toBe('1')

    now += 600
    const unlocked = await post(url, '/v1/rooms/resolve', { code: 'ABC123' })
    expect(unlocked.status).toBe(200)
  })

  it('caps per-room pending requests, per-room join rate and active rooms per IP', async () => {
    const { url } = await start({
      limits: { maxPendingPerRoom: 2, maxRoomsPerIp: 1, maxJoinsPerRoomPerMinute: 10 },
    })
    const secret = 'cap-secret-0123456789abcdef'
    expect((await post(url, '/v1/rooms', roomBody(secret))).status).toBe(201)

    // Same IP registering a second room hits maxRoomsPerIp.
    const secondRoom = await post(
      url,
      '/v1/rooms',
      roomBody('other-secret-0123456789abcdef', { code: 'XYZ789' }),
    )
    expect(secondRoom.status).toBe(429)

    // Same code again is a conflict (409).
    const duplicate = await post(url, '/v1/rooms', roomBody(secret))
    expect(duplicate.status).toBe(409)
    expect(duplicate.json.code).toBe('CODE_TAKEN')

    const joinBody = { memberName: 'p', mcVersion: '1.21.1', loader: 'neoforge' }
    expect((await post(url, '/v1/rooms/ABC123/join', joinBody)).status).toBe(202)
    expect((await post(url, '/v1/rooms/ABC123/join', joinBody)).status).toBe(202)
    const third = await post(url, '/v1/rooms/ABC123/join', joinBody)
    expect(third.status).toBe(429)
    expect(third.json.code).toBe('LOBBY_RATE_LIMITED')
  })

  it('rejects oversized bodies and expires rooms after missed heartbeats', async () => {
    let now = Date.now()
    const { url } = await start({
      now: () => now,
      limits: { maxBodyBytes: 512 },
    })
    const huge = await fetch(`${url}/v1/rooms/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABC123', pad: 'x'.repeat(500) }),
    })
    expect(huge.status).toBe(413)

    const secret = 'expire-secret-0123456789abcdef'
    expect((await post(url, '/v1/rooms', roomBody(secret, { expiresAt: now + 3600_000 }))).status).toBe(201)
    now += 61_000
    const closed = await post(url, '/v1/rooms/resolve', { code: 'ABC123' })
    expect(closed.status).toBe(410)
    expect(closed.json.code).toBe('ROOM_CLOSED')
  })

  it('lets the heartbeat refresh the ticket and expiresAt before handing it out', async () => {
    let now = Date.now()
    const { url } = await start({ now: () => now })
    const secret = 'beat-secret-0123456789abcdef'
    await post(url, '/v1/rooms', roomBody(secret, { expiresAt: now + 3600_000 }))
    now += 25_000
    const beat = await post(
      url,
      '/v1/rooms/ABC123/heartbeat',
      { ticket: 'MCL1.ABC123.fresh.signature', expiresAt: now + 7200_000 },
      secret,
    )
    expect(beat.status).toBe(200)
    expect(beat.json.expiresAt).toBe(now + 7200_000)

    const joined = await post(url, '/v1/rooms/ABC123/join', {
      memberName: 'p', mcVersion: '1.21.1', loader: 'neoforge',
    })
    await post(url, `/v1/rooms/ABC123/requests/${joined.json.requestId}`, { approve: true }, secret)
    const status = await fetch(`${url}/v1/rooms/ABC123/join/${joined.json.requestId}`)
    expect(((await status.json()) as any).ticket).toBe('MCL1.ABC123.fresh.signature')
  })
})
