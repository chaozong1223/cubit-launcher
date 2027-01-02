import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ScopedLogger } from '../../../kernel/logger'
import { LobbyClient, LobbyError } from '../lobby'
import { RoomService, type InstancePort, type LaunchPort } from '../room'
import { createLobbyServer, type LobbyServerHandle } from '../../../../../services/lobby/src/server'

const silentLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as unknown as ScopedLogger

const servers: LobbyServerHandle[] = []
const rooms: RoomService[] = []
const dirs: string[] = []

afterEach(async () => {
  for (const room of rooms.splice(0)) {
    try {
      await room.leave()
    } catch {
      // ignore cleanup failures
    }
  }
  for (const server of servers.splice(0)) await server.close()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-net-lobby-'))
  dirs.push(dir)
  return dir
}

async function startLobby(): Promise<string> {
  const lobby = createLobbyServer({ host: '127.0.0.1', port: 0 })
  servers.push(lobby)
  const address = await lobby.listen()
  return address.url
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function registerInput(secret: string, code = 'ABC123', autoApprove = false) {
  return {
    code,
    registrationSecretHash: sha256(secret),
    ticket: 'MCL1.ABC123.payload.signature',
    hostName: '房主',
    mcVersion: '1.21.1',
    loader: 'neoforge',
    loaderVersion: '21.1.268',
    maxMembers: 4,
    autoApprove,
    expiresAt: Date.now() + 3_600_000,
  }
}

class FakeLaunch implements LaunchPort {
  onEvent(): () => void {
    return () => undefined
  }
  async start(): Promise<{ sessionId: string }> {
    return { sessionId: 'session-1' }
  }
  status(): { state: string; sessionId: string | null } {
    return { state: 'running', sessionId: 'session-1' }
  }
}

const defaultInstance: InstancePort = {
  get: () => ({ mcVersion: '1.21.1', loader: { type: 'neoforge', version: '21.1.268' } }),
}

function makeRoom(options: {
  lobby: LobbyClient | null
  pollMs?: number
  instance?: InstancePort
}): RoomService {
  const room = new RoomService({
    dataRoot: tempRoot(),
    log: silentLog,
    launch: new FakeLaunch(),
    instance: options.instance ?? defaultInstance,
    tunnel: null,
    lanIp: '127.0.0.1',
    aliasIp: '127.0.0.55',
    maxMembers: 2,
    ticketTtlSeconds: 60,
    heartbeatIntervalMs: 100,
    heartbeatTimeoutMs: 1_000,
    directProbeTimeoutMs: 500,
    reconnectDelayMs: 10,
    autoProbe: false,
    sleep: async () => undefined,
    // Unit tests never wait on real multicast: LAN discovery always misses, so
    // a 6-digit code falls through to the lobby when one is configured.
    discoverRoom: async () => null,
    shortCodeDiscoveryTimeoutMs: 20,
    lobby: options.lobby,
    lobbyPollIntervalMs: options.pollMs ?? 25,
    lobbyHeartbeatIntervalMs: 5_000,
    ...(options.lobby ? { lobbyBaseUrl: 'http://127.0.0.1:1' } : {}),
  })
  rooms.push(room)
  return room
}

function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = (): void => {
      void Promise.resolve()
        .then(condition)
        .then((ready) => {
          if (ready) return resolve()
          if (Date.now() - started > timeoutMs) return reject(new Error('timeout'))
          setTimeout(tick, 20)
        })
    }
    tick()
  })
}

describe('LobbyClient against the local lobby', () => {
  it('registers, resolves, waits for approval, hands out one ticket, and closes', async () => {
    const client = new LobbyClient({ baseUrl: await startLobby() })
    const secret = 'registration-secret'
    const registered = await client.registerRoom(registerInput(secret))
    expect(registered).toMatchObject({ ok: true, code: 'ABC123' })

    const summary = await client.resolve('ABC123')
    expect(summary).toMatchObject({
      code: 'ABC123',
      hostName: '房主',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
      requiresApproval: true,
      maxMembers: 4,
    })

    const joined = await client.join('ABC123', {
      memberName: '玩家',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
    })
    expect(joined.state).toBe('pending')
    expect(joined.ticket).toBeUndefined()

    const listed = await client.listRequests('ABC123', secret)
    expect(listed.autoApprove).toBe(false)
    expect(listed.requests).toHaveLength(1)
    expect(listed.requests[0]).toMatchObject({
      id: joined.requestId,
      memberName: '玩家',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
    })

    await expect(client.listRequests('ABC123', 'wrong-secret')).rejects.toBeInstanceOf(LobbyError)
    await expect(client.listRequests('ABC123', 'wrong-secret')).rejects.toMatchObject({
      code: 'AUTH_FAILED',
      status: 401,
    })

    await client.decideRequest('ABC123', secret, joined.requestId, true)
    const approved = await client.joinStatus('ABC123', joined.requestId)
    expect(approved.state).toBe('approved')
    expect(approved.ticket).toBe('MCL1.ABC123.payload.signature')
    // One-time ticket: the second read reports the request as gone.
    await expect(client.joinStatus('ABC123', joined.requestId)).rejects.toMatchObject({
      code: 'REQUEST_NOT_FOUND',
    })

    const beat = await client.heartbeat('ABC123', secret, {
      ticket: 'MCL1.ABC123.fresh.signature',
      expiresAt: Date.now() + 7_200_000,
    })
    expect(beat.ok).toBe(true)

    await client.closeRoom('ABC123', secret)
    await expect(client.resolve('ABC123')).rejects.toMatchObject({ code: 'ROOM_CLOSED' })
  })

  it('refuses a member whose loader build differs and reports the host details', async () => {
    const client = new LobbyClient({ baseUrl: await startLobby() })
    await client.registerRoom(registerInput('secret', 'XYZ789'))
    await expect(
      client.join('XYZ789', {
        memberName: '玩家',
        mcVersion: '1.21.1',
        loader: 'neoforge',
        loaderVersion: '21.1.999',
      }),
    ).rejects.toMatchObject({
      code: 'LOADER_MISMATCH',
      host: { mcVersion: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.268' },
    })
  })

  it('maps network failures and non-JSON responses to LOBBY_UNAVAILABLE', async () => {
    const failing = new LobbyClient({
      baseUrl: 'http://127.0.0.1:1',
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED')
      },
    })
    await expect(failing.resolve('ABC123')).rejects.toMatchObject({
      code: 'LOBBY_UNAVAILABLE',
      status: 0,
    })

    const garbage = new LobbyClient({
      baseUrl: 'http://lobby.test',
      fetchImpl: async () => new Response('<html>bad gateway</html>', { status: 502 }),
    })
    await expect(garbage.resolve('ABC123')).rejects.toMatchObject({
      code: 'LOBBY_UNAVAILABLE',
      status: 502,
    })
  })
})

describe('RoomService lobby flow', () => {
  it('waits for host approval, then joins with the one-time full ticket', async () => {
    const url = await startLobby()
    const hostClient = new LobbyClient({ baseUrl: url })
    const host = makeRoom({ lobby: hostClient })
    const created = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    // Registration is best-effort/async: wait until the lobby can resolve it.
    await waitFor(async () => {
      try {
        await hostClient.resolve(created.code)
        return true
      } catch {
        return false
      }
    })

    const member = makeRoom({ lobby: new LobbyClient({ baseUrl: url }) })
    let pending: unknown = null
    try {
      await member.join({ ticket: created.code, instanceId: 'b' })
    } catch (error) {
      pending = error
    }
    expect(pending).toMatchObject({ code: 'JOIN_PENDING' })
    const details = (
      pending as {
        details?: { code?: string; requestId?: string; host?: { mcVersion?: string; loader?: string } }
      }
    ).details
    expect(details?.code).toBe(created.code)
    expect(details?.requestId).toBeTruthy()
    expect(details?.host).toMatchObject({ mcVersion: '1.21.1', loader: 'neoforge' })
    // While waiting the member holds no room state of its own.
    expect(member.status()).toBeNull()

    await waitFor(() => host.lobbyRequests().requests.length === 1)
    const request = host.lobbyRequests().requests[0]
    expect(request).toMatchObject({
      memberName: '玩家',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
    })

    await host.approveJoin({ requestId: request.id, approve: true })
    expect(host.lobbyRequests().requests).toHaveLength(0)

    const status = await member.lobbyJoinStatus({
      code: created.code,
      requestId: details?.requestId ?? '',
    })
    expect(status.state).toBe('approved')
    expect(status.ticket?.startsWith('MCL1.')).toBe(true)

    const joined = await member.join({ ticket: status.ticket ?? '', instanceId: 'b' })
    expect(joined.state).toBe('connected')
    expect(joined.transport).toBe('lan')
    expect(joined.role).toBe('member')
  })

  it('auto-approves when the host opts in and rejects incompatible versions before requesting', async () => {
    const url = await startLobby()
    const hostClient = new LobbyClient({ baseUrl: url })
    const host = makeRoom({ lobby: hostClient })
    const created = await host.create({
      instanceId: 'a',
      transport: 'lan',
      consentTunnel: false,
      autoApprove: true,
    })
    await waitFor(async () => {
      try {
        await hostClient.resolve(created.code)
        return true
      } catch {
        return false
      }
    })

    const wrongVersion = makeRoom({
      lobby: new LobbyClient({ baseUrl: url }),
      instance: { get: () => ({ mcVersion: '1.20.1', loader: { type: 'vanilla' } }) },
    })
    await expect(
      wrongVersion.join({ ticket: created.code, instanceId: 'b' }),
    ).rejects.toMatchObject({
      code: 'VERSION_MISMATCH',
      details: { host: { mcVersion: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.268' } },
    })
    expect(host.lobbyRequests().requests).toHaveLength(0)

    const member = makeRoom({ lobby: new LobbyClient({ baseUrl: url }) })
    const joined = await member.join({ ticket: created.code, instanceId: 'b' })
    expect(joined.state).toBe('connected')
    expect(joined.transport).toBe('lan')
  })

  it('reports rejection and maps lobby errors to link errors', async () => {
    const url = await startLobby()
    const hostClient = new LobbyClient({ baseUrl: url })
    const host = makeRoom({ lobby: hostClient })
    const created = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    await waitFor(async () => {
      try {
        await hostClient.resolve(created.code)
        return true
      } catch {
        return false
      }
    })

    const member = makeRoom({ lobby: new LobbyClient({ baseUrl: url }) })
    let requestId = ''
    try {
      await member.join({ ticket: created.code, instanceId: 'b' })
    } catch (error) {
      requestId =
        (error as { details?: { requestId?: string } }).details?.requestId ?? ''
    }
    await waitFor(() => host.lobbyRequests().requests.length === 1)
    await host.approveJoin({ requestId, approve: false })
    const rejected = await member.lobbyJoinStatus({ code: created.code, requestId })
    expect(rejected.state).toBe('rejected')

    // A code that is no longer registered maps to ROOM_NOT_FOUND.
    const orphan = makeRoom({ lobby: new LobbyClient({ baseUrl: url }) })
    await expect(orphan.join({ ticket: 'ZZZZZZ', instanceId: 'b' })).rejects.toMatchObject({
      code: 'ROOM_NOT_FOUND',
    })
  })

  it('keeps the LAN-only error when no lobby is configured', async () => {
    const member = makeRoom({ lobby: null })
    await expect(member.join({ ticket: 'ABC123', instanceId: 'b' })).rejects.toMatchObject({
      code: 'INVITE_INCOMPLETE',
    })
  })

  it('validates the lobby URL in updateSettings and clears it back to disabled', async () => {
    const host = makeRoom({ lobby: new LobbyClient({ baseUrl: await startLobby() }) })
    await expect(
      host.updateSettings({ lobbyBaseUrl: 'http://lobby.example.com' }),
    ).rejects.toMatchObject({ code: 'INVITE_INVALID' })
    const updated = await host.updateSettings({ lobbyBaseUrl: '  https://lobby.example.com/  ' })
    expect(updated.lobbyBaseUrl).toBe('https://lobby.example.com')
    const cleared = await host.updateSettings({ lobbyBaseUrl: '' })
    expect(cleared.lobbyBaseUrl).toBeNull()
  })
})
