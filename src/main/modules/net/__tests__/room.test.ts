import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ScopedLogger } from '../../../kernel/logger'
import { toHandlerErrorShape } from '../../../kernel/error-shape'
import { RoomService, parseWorldPort, type InstancePort, type LaunchPort } from '../room'
import {
  issueTicket,
  createRoomIdentity,
  parseTicket,
  LinkError,
  MAX_TICKET_ENDPOINTS,
} from '../ticket'
import { HostControl } from '../control'
import type { TunnelPort } from '../easytier'
import { findFreePort } from '../easytier'
import type { TicketTunnel } from '../ticket'
import type { PublicIpResult } from '../publicip'
import type { RoomAnnouncement } from '../lan-announce'

const dirs: string[] = []
const rooms: RoomService[] = []

afterEach(async () => {
  for (const room of rooms.splice(0)) {
    try {
      await room.leave()
    } catch {
      // ignore
    }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const silentLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as unknown as ScopedLogger

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-net-'))
  dirs.push(dir)
  return dir
}

class FakeLaunch implements LaunchPort {
  starts: Array<{ instanceId: string; accountId: string | null; server: { host: string; port: number } | null }> = []
  private listeners = new Map<string, Set<(payload: unknown) => void>>()

  onEvent(event: string, listener: (payload: unknown) => void): () => void {
    const set = this.listeners.get(event) ?? new Set()
    set.add(listener)
    this.listeners.set(event, set)
    return () => set.delete(listener)
  }

  emit(event: string, payload: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(payload)
  }

  async start(input: {
    instanceId: string
    accountId: string | null
    server: { host: string; port: number } | null
  }): Promise<{ sessionId: string }> {
    this.starts.push(input)
    return { sessionId: 'session-1' }
  }

  status(): { state: string; sessionId: string | null } {
    return { state: 'running', sessionId: 'session-1' }
  }
}

function instances(overrides: Record<string, string> = {}): InstancePort {
  return {
    get(id: string) {
      return {
        mcVersion: overrides[id] ?? '1.20.1',
        loader: { type: 'vanilla' },
      }
    },
  }
}

function makeRoom(options: {
  launch?: LaunchPort
  instance?: InstancePort
  tunnel?: TunnelPort | null
  maxMembers?: number
  dataRoot?: string
  publicIp?: string | null
  autoProbe?: boolean
  relayPeers?: string[]
  publicRelays?: boolean
  forceRelay?: boolean
  relayProbe?: (peer: string) => Promise<boolean>
  discoverRelays?: typeof import('../relay-discovery').discoverRelayPeers
  probe?: (input: { cliPath: string | null; rpcPort: number | null }) => Promise<PublicIpResult>
  sleep?: (ms: number) => Promise<void>
  discoverRoom?: (
    code: string,
    options: { timeoutMs: number; log: ScopedLogger },
  ) => Promise<RoomAnnouncement | null>
} = {}): RoomService {
  const room = new RoomService({
    dataRoot: options.dataRoot ?? tempRoot(),
    log: silentLog,
    launch: options.launch ?? new FakeLaunch(),
    instance: options.instance ?? instances(),
    tunnel: options.tunnel ?? null,
    lanIp: '127.0.0.1',
    aliasIp: '127.0.0.55',
    maxMembers: options.maxMembers ?? 2,
    ticketTtlSeconds: 60,
    heartbeatIntervalMs: 100,
    heartbeatTimeoutMs: 1_000,
    directProbeTimeoutMs: 500,
    reconnectDelayMs: 10,
    publicIp: options.publicIp ?? null,
    relayPeers: options.relayPeers,
    publicRelays: options.publicRelays,
    forceRelay: options.forceRelay,
    ...(options.relayProbe ? { relayProbe: options.relayProbe } : {}),
    ...(options.discoverRelays ? { discoverRelays: options.discoverRelays } : {}),
    // Tests never touch the real network: the probe is off unless a test
    // injects its own `probe` seam.
    autoProbe: options.autoProbe ?? false,
    ...(options.probe ? { probe: options.probe } : {}),
    sleep: options.sleep ?? (async () => undefined),
    // Unit tests never wait on real multicast; short-code tests inject a lookup.
    discoverRoom: options.discoverRoom ?? (async () => null),
  })
  rooms.push(room)
  return room
}

function waitFor(condition: () => boolean, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = (): void => {
      if (condition()) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout'))
      setTimeout(tick, 20)
    }
    tick()
  })
}

const tunnel: TicketTunnel = {
  provider: 'easytier',
  version: '2.7.0',
  vip: '10.144.144.1',
  mappedCidr: '192.168.77.1/32',
  worldPort: 25565,
  controlPort: 25998,
  peerPort: 11010,
  lanControlPort: 25999,
}

describe('RoomService LAN flow', () => {
  it('creates a room, copies a full ticket, joins, updates the world and enters it', async () => {
    const launch = new FakeLaunch()
    const host = makeRoom({ launch })
    const created = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    expect(created.state).toBe('waiting')
    expect(created.role).toBe('host')
    expect(created.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/)
    expect(created.invite).toBe(`MCL-${created.code}`)
    expect(created.tunnel.state).toBe('idle')
    expect(created.ports.control).toBeGreaterThan(0)

    const invite = await host.copyInvite()
    expect(invite.ticket.startsWith('MCL1.')).toBe(true)
    expect(invite.code).toBe(created.code)
    expect(parseTicket(invite.ticket).payload.code).toBe(created.code)

    const member = makeRoom({ launch })
    const joined = await member.join({ ticket: invite.ticket, instanceId: 'b' })
    expect(joined.state).toBe('connected')
    expect(joined.role).toBe('member')
    expect(joined.transport).toBe('lan')
    expect(joined.members).toHaveLength(2)
    expect(joined.members[0]).toMatchObject({ role: 'host', pingMs: 0 })
    expect(joined.members[1]).toMatchObject({ role: 'member' })
    expect(host.status()?.members).toHaveLength(2)
    await waitFor(
      () =>
        host
          .status()
          ?.members.some((member) => member.role === 'member' && member.pingKnown) === true,
    )
    const hostSideMember = host.status()?.members.find((member) => member.role === 'member')
    expect(hostSideMember?.pingMs).not.toBeNull()
    expect(hostSideMember?.pingLabel).toMatch(/ms$/)

    await host.setWorldPort({ port: 25565 })
    await waitFor(() => member.status()?.world.port === 25565)
    expect(host.status()?.world.state).toBe('open')
    expect(parseTicket((await host.copyInvite()).ticket).payload.tunnel.worldPort).toBe(25565)

    const entered = await member.enterWorld({ instanceId: 'b', accountId: null })
    expect(entered.sessionId).toBe('session-1')
    expect(entered.server).toEqual({ host: '127.0.0.1', port: 25565 })
    expect(launch.starts[0]).toEqual({
      instanceId: 'b',
      accountId: null,
      server: { host: '127.0.0.1', port: 25565 },
    })
  })

  it('lists a local LAN world through the contract method', async () => {
    const dataRoot = tempRoot()
    const gameDir = path.join(dataRoot, 'logs', 'game', '1.20.1')
    fs.mkdirSync(gameDir, { recursive: true })
    fs.writeFileSync(
      path.join(gameDir, '20261021-201500.log'),
      '[20:15:00] [Server thread/INFO]: Started serving on 51234\n',
      'utf8',
    )
    const member = makeRoom({ dataRoot })
    const result = await member.lanWorlds({ timeoutMs: 300 })
    expect(result.reason).toBeNull()
    expect(result.worlds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ host: '127.0.0.1', port: 51234, source: 'local-log' }),
      ]),
    )
  })

  it('returns a readable reason when no LAN world is discoverable', async () => {
    const member = makeRoom()
    const result = await member.lanWorlds({ timeoutMs: 150 })
    expect(result.worlds).toEqual([])
    expect(result.reason).toContain('未发现局域网世界')
  })

  it('joins a discovered LAN world with a real launch server argument', async () => {
    const launch = new FakeLaunch()
    const member = makeRoom({ launch })
    const result = await member.joinLanWorld({
      worldId: 'local:1.20.1:51234',
      host: '127.0.0.1',
      port: 51234,
      instanceId: 'b',
      accountId: null,
    })
    expect(result.server).toEqual({ host: '127.0.0.1', port: 51234 })
    expect(launch.starts[0]).toMatchObject({
      instanceId: 'b',
      accountId: null,
      server: { host: '127.0.0.1', port: 51234 },
    })
  })

  it('joins a LAN world advertised on a Radmin VPN 26.x subnet', async () => {
    const launch = new FakeLaunch()
    const member = new RoomService({
      dataRoot: tempRoot(),
      log: silentLog,
      launch,
      instance: instances(),
      lanIp: '127.0.0.1',
      networkInterfaces: () =>
        ({
          Radmin: [
            {
              address: '26.125.118.58',
              netmask: '255.255.255.0',
              family: 'IPv4',
              internal: false,
              cidr: '26.125.118.58/24',
              mac: '00:00:00:00:00:02',
            },
          ],
        }) as never,
    })
    rooms.push(member)
    const result = await member.joinLanWorld({
      worldId: 'lan:26.125.118.57:51234',
      host: '26.125.118.57',
      port: 51234,
      instanceId: 'b',
      accountId: null,
    })
    expect(result.server).toEqual({ host: '26.125.118.57', port: 51234 })
    expect(launch.starts[0].server).toEqual({ host: '26.125.118.57', port: 51234 })
  })

  it('rejects public LAN host addresses (SSRF guard)', async () => {
    const member = makeRoom()
    await expect(
      member.joinLanWorld({
        worldId: 'lan:8.8.8.8:51234',
        host: '8.8.8.8',
        port: 51234,
        instanceId: 'b',
        accountId: null,
      }),
    ).rejects.toMatchObject({ code: 'INVITE_INVALID' })
  })

  it('distinguishes a stale invite after the host closed from a manual-mapping failure', async () => {
    const host = makeRoom()
    await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    const invite = await host.copyInvite()
    await host.leave()
    const member = makeRoom()
    const joined = await member.join({ ticket: invite.ticket, instanceId: 'a' })
    expect(joined.state).toBe('error')
    expect(joined.error?.code).toBe('NETWORK_UNREACHABLE')
    expect(joined.transport).toBe('none')
  })

  it('returns distinct localized errors for tampered, expired and mismatched invites', async () => {
    const host = makeRoom()
    await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    const invite = await host.copyInvite()

    const [prefix, code, payload, signature] = invite.ticket.split('.')
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      tunnel: { worldPort: number }
    }
    decoded.tunnel.worldPort = 25566
    const tampered = `${prefix}.${code}.${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${signature}`
    const tamperedMember = makeRoom()
    const tamperedResult = await tamperedMember.join({ ticket: tampered, instanceId: 'a' })
    expect(tamperedResult.error).toMatchObject({
      code: 'TICKET_SIGNATURE_INVALID',
      message: '邀请码被修改，无法验证',
    })

    const identity = createRoomIdentity({
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 4,
    })
    const expired = issueTicket({
      identity,
      endpoints: [{ kind: 'lan', host: '127.0.0.1', port: 1 }],
      tunnel,
      now: 1_700_000_000,
      ttlSeconds: 1,
    })
    const expiredMember = makeRoom()
    const expiredResult = await expiredMember.join({ ticket: expired.ticket, instanceId: null })
    expect(expiredResult.error).toMatchObject({
      code: 'INVITE_EXPIRED',
      message: '邀请码已过期，请让房主重新生成',
    })

    const mismatchMember = makeRoom({ instance: instances({ b: '1.20.4' }) })
    const mismatchResult = await mismatchMember.join({ ticket: invite.ticket, instanceId: 'b' })
    expect(mismatchResult.error).toMatchObject({
      code: 'VERSION_MISMATCH',
      message: '双方游戏版本不一致，暂时不能加入',
    })
  })

  it('enters the world through the member tunnel control plane', async () => {
    const identity = createRoomIdentity({
      hostName: 'tunnel-host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 4,
    })
    const hostControl = new HostControl({
      code: identity.code,
      token: identity.netSecret,
      hostName: identity.hostName,
      mcVersion: identity.mc.version,
      loader: identity.mc.loader,
      maxMembers: 4,
      log: silentLog,
      heartbeatTimeoutMs: 2_000,
    })
    const controlPort = await hostControl.listen('127.0.0.1')
    hostControl.setWorld({ port: 25565, state: 'open', address: null })
    const issued = issueTicket({
      identity,
      endpoints: [{ kind: 'lan', host: '10.255.255.1', port: 1 }],
      tunnel: {
        provider: 'easytier',
        version: '2.7.0',
        vip: '10.144.144.1',
        mappedCidr: '192.168.77.1/32',
        worldPort: 25565,
        controlPort,
        peerPort: 11010,
        lanControlPort: null,
      },
      ttlSeconds: 60,
    })
    const tunnelPort: TunnelPort = {
      ensureInstalled: async () => undefined,
      startHost: async () => ({ pid: null, rpcPort: 1, peerPort: null, localWorldPort: null, localControlPort: null }),
      startMember: async () => ({
        pid: null,
        rpcPort: 2,
        peerPort: null,
        localWorldPort: 60_001,
        localControlPort: controlPort,
      }),
      addPortForward: async () => undefined,
      stop: async () => undefined,
    }
    const launch = new FakeLaunch()
    const member = makeRoom({ tunnel: tunnelPort, launch })
    const joined = await member.join({ ticket: issued.ticket, instanceId: 'b' })
    expect(joined.state).toBe('connected')
    expect(joined.transport).toBe('p2p')
    expect(joined.members[0]).toMatchObject({ role: 'host' })
    const entered = await member.enterWorld({ instanceId: 'b', accountId: null })
    expect(entered.server).toEqual({ host: '127.0.0.1', port: 60_001 })
    expect(launch.starts[0].server).toEqual({ host: '127.0.0.1', port: 60_001 })
    await hostControl.close()
  })

  it('rejoins with an old invite after host close and returns a distinct network error', async () => {
    const host = makeRoom()
    await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    const invite = await host.copyInvite()
    const member = makeRoom()
    expect((await member.join({ ticket: invite.ticket, instanceId: 'a' })).state).toBe('connected')
    await host.leave()
    await waitFor(() => member.status()?.state === 'error')
    const rejoin = await member.join({ ticket: invite.ticket, instanceId: 'a' })
    expect(rejoin.state).toBe('error')
    expect(rejoin.error?.code).toBe('NETWORK_UNREACHABLE')
  })

  it('rejects a bare 6-char code when the room is not announced on this LAN', async () => {
    const started: string[] = []
    const tunnelPort: TunnelPort = {
      ensureInstalled: async () => undefined,
      startHost: async () => {
        started.push('host')
        throw new Error('not used')
      },
      startMember: async () => {
        started.push('member')
        throw new Error('short-code joins must not start an EasyTier tunnel')
      },
      addPortForward: async () => undefined,
      stop: async () => undefined,
    }
    const host = makeRoom()
    const created = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    expect(created.code).toHaveLength(6)
    const member = makeRoom({ tunnel: tunnelPort })
    const failure = await member.join({ ticket: 'A3K9QZ', instanceId: 'a' }).then(
      () => null,
      (error: unknown) => error,
    )
    expect(failure).toMatchObject({ code: 'INVITE_INCOMPLETE' })
    expect(toHandlerErrorShape(failure)).toMatchObject({
      code: 'INVITE_INCOMPLETE',
      message: expect.stringContaining('仅限同一局域网'),
    })
    expect(member.status()?.state).toBe('error')
    expect(member.status()?.error?.message).toContain('仅限同一局域网')
    expect(started).toEqual([])
    await host.dispose()
  })

  it('joins a LAN room by 6-char code and uses the real random world port from WELCOME', async () => {
    const started: string[] = []
    const refusingTunnel: TunnelPort = {
      ensureInstalled: async () => undefined,
      startHost: async () => {
        started.push('host')
        throw new Error('not used')
      },
      startMember: async () => {
        started.push('member')
        throw new Error('short-code joins must not start an EasyTier tunnel')
      },
      addPortForward: async () => undefined,
      stop: async () => undefined,
    }
    const host = makeRoom()
    const created = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    expect(created.ports.control).toBeGreaterThan(0)
    // Minecraft's "Open to LAN" picks a random port, not 25565.
    await host.setWorldPort({ port: 60321 })

    const launch = new FakeLaunch()
    const member = makeRoom({
      tunnel: refusingTunnel,
      launch,
      discoverRoom: async (code) => ({
        code,
        host: '127.0.0.1',
        controlPort: created.ports.control as number,
        hostName: '房主',
        mcVersion: '1.20.1',
        loader: 'vanilla',
        maxMembers: 2,
      }),
    })
    const joined = await member.join({ ticket: created.code, instanceId: 'b' })
    expect(joined.state).toBe('connected')
    expect(joined.transport).toBe('lan')
    expect(joined.error).toBeNull()
    expect(joined.world.port).toBe(60321)
    expect(joined.members).toHaveLength(2)
    expect(host.status()?.members).toHaveLength(2)
    expect(started).toEqual([])

    const entered = await member.enterWorld({ instanceId: 'b', accountId: null })
    expect(entered.server).toEqual({ host: '127.0.0.1', port: 60321 })
    expect(launch.starts[0].server).toEqual({ host: '127.0.0.1', port: 60321 })

    // A port change after joining reaches the member through the control plane.
    await host.setWorldPort({ port: 61000 })
    await waitFor(() => member.status()?.world.port === 61000)
    expect((await member.enterWorld({ instanceId: 'b', accountId: null })).server).toEqual({
      host: '127.0.0.1',
      port: 61000,
    })
    await host.dispose()
  })

  it('reports a short-code member disconnect directly without a reconnect phase', async () => {
    const host = makeRoom()
    const created = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    const member = makeRoom({
      discoverRoom: async (code) => ({
        code,
        host: '127.0.0.1',
        controlPort: created.ports.control as number,
        hostName: '房主',
        mcVersion: '1.20.1',
        loader: 'vanilla',
        maxMembers: 2,
      }),
    })
    const states: string[] = []
    const memberStatuses: string[] = []
    member.onEvent('state', (payload) => {
      const state = (payload as { state?: unknown }).state
      if (typeof state === 'string') states.push(state)
    })
    member.onEvent('members', (payload) => {
      for (const entry of payload as Array<{ role?: string; status?: string }>) {
        if (entry.role === 'member' && typeof entry.status === 'string') {
          memberStatuses.push(entry.status)
        }
      }
    })
    const joined = await member.join({ ticket: created.code, instanceId: 'b' })
    expect(joined.state).toBe('connected')
    states.length = 0
    memberStatuses.length = 0

    await host.leave()
    await waitFor(() => member.status()?.state === 'error')
    expect(['ROOM_CLOSED', 'NETWORK_UNREACHABLE']).toContain(member.status()?.error?.code)
    expect(states).not.toContain('connecting')
    expect(memberStatuses).not.toContain('reconnecting')
    expect(memberStatuses.at(-1)).toBe('disconnected')
  })

  it('refuses a second join with a short code while already in a room', async () => {
    const host = makeRoom()
    await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    const invite = await host.copyInvite()
    let lookups = 0
    const member = makeRoom({
      discoverRoom: async () => {
        lookups += 1
        return null
      },
    })
    expect((await member.join({ ticket: invite.ticket, instanceId: 'a' })).state).toBe('connected')
    const busy = await member.join({ ticket: host.status()?.code ?? 'A3K9QZ', instanceId: 'a' })
    expect(busy.state).toBe('connected')
    expect(busy.error?.code).toBe('ROOM_CLOSED')
    expect(lookups).toBe(0)
    await expect(
      member.joinByCode({ code: host.status()?.code ?? 'A3K9QZ', instanceId: 'a' }),
    ).rejects.toMatchObject({ code: 'ROOM_CLOSED' })
    await host.dispose()
  })

  it('shares a server on any port and lets a LAN member join by code with that port', async () => {
    const host = makeRoom({ tunnel: hostTunnel() })
    const shared = await host.shareServer({ port: 25566, mcVersion: '1.20.1' })
    expect(shared.state).toBe('waiting')
    expect(shared.world.port).toBe(25566)
    expect(shared.ports.control).toBeGreaterThan(0)
    const lanControlPort = (
      JSON.parse((await host.diagnose()).json) as { ports: { lanControl: number | null } }
    ).ports.lanControl
    expect(lanControlPort).toBeGreaterThan(0)

    const member = makeRoom({
      discoverRoom: async (code) => ({
        code,
        host: '127.0.0.1',
        controlPort: lanControlPort as number,
        hostName: '房主',
        mcVersion: '1.20.1',
        loader: 'vanilla',
        maxMembers: 2,
      }),
    })
    const joined = await member.join({ ticket: shared.code, instanceId: 'b' })
    expect(joined.state).toBe('connected')
    expect(joined.transport).toBe('lan')
    expect(joined.world.port).toBe(25566)
    expect(joined.host).toMatchObject({ mcVersion: '1.20.1', loader: 'vanilla' })
    expect((await member.enterWorld({ instanceId: 'b', accountId: null })).server).toEqual({
      host: '127.0.0.1',
      port: 25566,
    })
    await host.dispose()
  })

  it('shares a modded server with its real loader and lets a matching instance join', async () => {
    const host = makeRoom({ tunnel: hostTunnel() })
    const shared = await host.shareServer({
      port: 25566,
      mcVersion: '1.20.1',
      loader: 'forge',
    })
    expect(shared.host.loader).toBe('forge')
    const invite = await host.copyInvite()
    expect(parseTicket(invite.ticket).payload.mc.loader).toBe('forge')
    const lanControlPort = (
      JSON.parse((await host.diagnose()).json) as { ports: { lanControl: number | null } }
    ).ports.lanControl
    expect(lanControlPort).toBeGreaterThan(0)

    const forgeInstance: InstancePort = {
      get: () => ({ mcVersion: '1.20.1', loader: { type: 'forge' }, dirName: 'b' }),
    }
    const codeMember = makeRoom({
      instance: forgeInstance,
      discoverRoom: async (code) => ({
        code,
        host: '127.0.0.1',
        controlPort: lanControlPort as number,
        hostName: '房主',
        mcVersion: '1.20.1',
        loader: 'forge',
        maxMembers: 2,
      }),
    })
    const byCode = await codeMember.join({ ticket: shared.code, instanceId: 'b' })
    expect(byCode.state).toBe('connected')
    expect(byCode.host.loader).toBe('forge')

    const ticketMember = makeRoom({ instance: forgeInstance })
    const byTicket = await ticketMember.join({ ticket: invite.ticket, instanceId: 'b' })
    expect(byTicket.state).toBe('connected')
    expect(byTicket.host.loader).toBe('forge')

    const vanillaMember = makeRoom({
      discoverRoom: async (code) => ({
        code,
        host: '127.0.0.1',
        controlPort: lanControlPort as number,
        hostName: '房主',
        mcVersion: '1.20.1',
        loader: 'forge',
        maxMembers: 2,
      }),
    })
    await expect(vanillaMember.join({ ticket: shared.code, instanceId: 'b' })).rejects.toMatchObject({
      code: 'LOADER_MISMATCH',
    })
    await host.dispose()
  })

  it('rejects a LAN short-code join whose version does not match the instance', async () => {
    const host = makeRoom()
    const created = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    const member = makeRoom({
      instance: instances({ b: '1.20.4' }),
      discoverRoom: async (code) => ({
        code,
        host: '127.0.0.1',
        controlPort: created.ports.control as number,
        hostName: '房主',
        mcVersion: '1.20.1',
        loader: 'vanilla',
        maxMembers: 2,
      }),
    })
    await expect(member.join({ ticket: created.code, instanceId: 'b' })).rejects.toMatchObject({
      code: 'VERSION_MISMATCH',
    })
    expect(member.status()?.state).toBe('error')
    await host.dispose()
  })

  it('notifies the member when the host closes and ends in a readable error', async () => {
    const host = makeRoom()
    const created = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    const invite = await host.copyInvite()
    const member = makeRoom()
    expect((await member.join({ ticket: invite.ticket, instanceId: 'b' })).state).toBe('connected')
    expect(created.state).toBe('waiting')

    await host.leave()
    await waitFor(() => member.status()?.state === 'error')
    expect(['ROOM_CLOSED', 'NETWORK_UNREACHABLE']).toContain(member.status()?.error?.code)
  })

  it('rejects a version mismatch before joining', async () => {
    const host = makeRoom()
    await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    const invite = await host.copyInvite()
    const member = makeRoom({ instance: instances({ b: '1.20.4' }) })
    const joined = await member.join({ ticket: invite.ticket, instanceId: 'b' })
    expect(joined.state).toBe('error')
    expect(joined.error?.code).toBe('VERSION_MISMATCH')
  })
})

describe('RoomService fallback and helpers', () => {
  it('creates a host with the tunnel enabled and exposes its peer/control ports', async () => {
    const calls: string[] = []
    let stopCalls = 0
    const fakeTunnel: TunnelPort = {
      ensureInstalled: async () => {
        calls.push('install')
      },
      startHost: async (input) => {
        calls.push(`host:${input.aliasIp}:${input.lanIp}`)
        return { pid: 41_001, rpcPort: 41_001, peerPort: 41_002, localWorldPort: null, localControlPort: null }
      },
      startMember: async () => ({ pid: 41_002, rpcPort: 1, peerPort: null, localWorldPort: null, localControlPort: null }),
      addPortForward: async () => undefined,
      stop: async () => {
        stopCalls += 1
      },
    }
    const host = makeRoom({ tunnel: fakeTunnel })
    const created = await host.create({ instanceId: 'a', transport: 'auto', consentTunnel: true })
    expect(created.state).toBe('waiting')
    expect(created.tunnel.state).toBe('up')
    expect(created.transport).toBe('p2p')
    expect(created.ports.peer).toBe(41_002)
    expect(created.ports.control).toBeGreaterThan(0)
    const parsed = parseTicket((await host.copyInvite()).ticket).payload
    expect(parsed.tunnel.peerPort).toBe(41_002)
    expect(parsed.tunnel.controlPort).toBe(created.ports.control)
    expect(calls).toEqual(['install', 'host:127.0.0.55:127.0.0.1'])
    await host.dispose()
    expect(stopCalls).toBe(1)
  })

  it('keeps the LAN room available when the tunnel cannot start', async () => {
    const host = makeRoom({ tunnel: null })
    const created = await host.create({ instanceId: 'a', transport: 'auto', consentTunnel: true })
    expect(created.state).toBe('waiting')
    expect(created.transport).toBe('lan')
    expect(created.tunnel.state).toBe('failed')
    expect(created.error?.code).toBe('TUNNEL_START_FAILED')
    expect(created.invite).toMatch(/^MCL-/)
  })

  it('can create a new room after leaving the previous one', async () => {
    const host = makeRoom()
    const first = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    expect(first.state).toBe('waiting')
    await host.leave()
    expect(host.status()).toBeNull()
    const second = await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    expect(second.state).toBe('waiting')
    expect(second.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}$/)
  })

  it('emits contract events for state/members/world', async () => {
    const host = makeRoom()
    const events: string[] = []
    host.onEvent('state', () => events.push('state'))
    host.onEvent('members', () => events.push('members'))
    host.onEvent('world', () => events.push('world'))
    await host.create({ instanceId: 'a', transport: 'lan', consentTunnel: false })
    await host.setWorldPort({ port: 25565 })
    expect(events).toContain('state')
    expect(events).toContain('world')
  })

  it('falls back to a manual mapping guide when the tunnel cannot start', async () => {
    const identity = createRoomIdentity({
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 4,
    })
    const issued = issueTicket({
      identity,
      endpoints: [{ kind: 'lan', host: '10.255.255.1', port: 1 }],
      tunnel,
      ttlSeconds: 60,
    })
    const failingTunnel: TunnelPort = {
      ensureInstalled: async () => undefined,
      startHost: async () => {
        throw new LinkError('TUNNEL_START_FAILED', 'not used')
      },
      startMember: async () => {
        throw new LinkError('TUNNEL_START_FAILED', 'no sidecar')
      },
      addPortForward: async () => undefined,
      stop: async () => undefined,
    }
    const member = makeRoom({ tunnel: failingTunnel })
    const joined = await member.join({ ticket: issued.ticket, instanceId: null })
    expect(joined.state).toBe('error')
    expect(joined.transport).toBe('manual')
    expect(joined.error?.code).toBe('PORT_MAPPING_REQUIRED')
    expect(joined.error?.retryable).toBe(true)
    expect(joined.manual?.steps.length).toBeGreaterThan(2)
  })

  it('parses the vanilla LAN world log lines', () => {
    expect(parseWorldPort('[12:00:00] [Server thread/INFO]: Started serving on 51234')).toBe(51234)
    expect(parseWorldPort('[12:00:00] [Render thread/INFO]: Local game hosted on port 25565')).toBe(25565)
    expect(parseWorldPort('Starting Minecraft server on *:25565')).toBe(25565)
    expect(parseWorldPort('no port here')).toBeNull()
  })
})

function hostTunnel(peerPort = 41_002): TunnelPort {
  return {
    ensureInstalled: async () => undefined,
    startHost: async () => ({
      pid: 41_001,
      rpcPort: 41_001,
      peerPort,
      localWorldPort: null,
      localControlPort: null,
    }),
    startMember: async () => ({
      pid: 41_003,
      rpcPort: 3,
      peerPort: null,
      localWorldPort: null,
      localControlPort: null,
    }),
    addPortForward: async () => undefined,
    stop: async () => undefined,
  }
}

describe('RoomService WAN endpoint and settings', () => {
  it('writes the hand-typed public address into the invite as the WAN endpoint', async () => {
    const host = makeRoom({ tunnel: hostTunnel(), publicIp: '198.51.100.7' })
    const created = await host.create({ instanceId: 'a', transport: 'auto', consentTunnel: true })
    expect(created.state).toBe('waiting')
    expect(created.transport).toBe('p2p')

    const payload = parseTicket((await host.copyInvite()).ticket).payload
    expect(payload.endpoints[0]).toEqual({ kind: 'wan', host: '198.51.100.7', port: 41_002 })
    expect(host.settings()).toMatchObject({
      manualPublicIp: '198.51.100.7',
      effectivePublicIp: '198.51.100.7',
      manual: true,
      wanPort: 41_002,
    })
    await host.dispose()
  })

  it('records a successful probe and publishes it when nothing is typed', async () => {
    const host = makeRoom({
      tunnel: hostTunnel(),
      autoProbe: true,
      probe: async () => ({
        ip: '203.0.113.44',
        source: 'echo',
        detail: '来自 https://4.ipw.cn',
      }),
    })
    await host.create({ instanceId: 'a', transport: 'auto', consentTunnel: true })
    const payload = parseTicket((await host.copyInvite()).ticket).payload
    expect(payload.endpoints[0]).toEqual({ kind: 'wan', host: '203.0.113.44', port: 41_002 })
    expect(host.settings().detectedPublicIp).toBe('203.0.113.44')
    await host.dispose()
  })

  it('keeps a failed probe visible and stays LAN-only unless public relays are enabled', async () => {
    let discoveredCalls = 0
    const host = makeRoom({
      tunnel: hostTunnel(),
      autoProbe: true,
      probe: async () => ({ ip: null, source: 'none', detail: '4.ipw.cn 不可达：timeout' }),
      discoverRelays: async () => {
        discoveredCalls += 1
        return ['tcp://183.66.27.22:39409']
      },
    })
    await host.create({ instanceId: 'a', transport: 'auto', consentTunnel: true })
    const payload = parseTicket((await host.copyInvite()).ticket).payload
    // Public discovery is opt-in (D4=B): without it the invite only carries LAN.
    expect(discoveredCalls).toBe(0)
    expect(payload.endpoints).toHaveLength(1)
    expect(payload.endpoints[0]?.kind).toBe('lan')
    expect(host.settings().probeDetail).toContain('4.ipw.cn')
    expect(host.settings().effectivePublicIp).toBeNull()
    expect(host.settings().publicRelays).toBe(false)
    await host.dispose()
  })

  it('uses discovered public relays only after opt-in and ranks reachable ones first', async () => {
    const host = makeRoom({
      tunnel: hostTunnel(),
      publicRelays: true,
      relayPeers: ['tcp://user.example:11010'],
      discoverRelays: async (userPeers) => [
        ...userPeers,
        'tcp://bad.example:11010',
        'tcp://good.example:11010',
      ],
      relayProbe: async (peer) => peer.includes('good.example') || peer.includes('user.example'),
    })
    await host.create({ instanceId: 'a', transport: 'auto', consentTunnel: true })
    const payload = parseTicket((await host.copyInvite()).ticket).payload
    const relays = payload.endpoints
      .filter((endpoint) => endpoint.kind === 'relay')
      .map((endpoint) => endpoint.host)
    expect(relays).toContain('user.example')
    expect(relays).toContain('good.example')
    expect(relays).toContain('bad.example')
    expect(relays.indexOf('user.example')).toBeLessThan(relays.indexOf('bad.example'))
    expect(relays.indexOf('good.example')).toBeLessThan(relays.indexOf('bad.example'))
    // Settings expose only what the user configured, never discovered peers.
    expect(host.settings().relayPeers).toEqual(['tcp://user.example:11010'])
    expect(host.settings().publicRelays).toBe(true)
    // A configured relay is not a relay path: the room itself is still p2p/lan.
    expect(host.settings().forceRelay).toBe(false)
    expect(host.status()?.tunnel.relay).toBe(false)
    await host.dispose()
  })

  it('persists settings and re-issues the live invite', async () => {
    const dir = tempRoot()
    const host = makeRoom({ tunnel: hostTunnel(), dataRoot: dir })
    await host.create({ instanceId: 'a', transport: 'auto', consentTunnel: true })

    const updated = await host.updateSettings({
      manualPublicIp: '203.0.113.5',
      relayPeers: ['tcp://relay.example.com:11010'],
    })
    expect(updated.effectivePublicIp).toBe('203.0.113.5')
    expect(updated.relayPeers).toEqual(['tcp://relay.example.com:11010'])

    const payload = parseTicket((await host.copyInvite()).ticket).payload
    expect(payload.endpoints).toEqual([
      { kind: 'wan', host: '203.0.113.5', port: 41_002 },
      { kind: 'lan', host: '127.0.0.1', port: expect.any(Number) },
      { kind: 'relay', host: 'relay.example.com', port: 11010 },
    ])

    const saved = JSON.parse(
      fs.readFileSync(path.join(dir, 'modules', 'net', 'config.json'), 'utf8'),
    ) as { publicIp: string; relayPeers: string[]; autoProbe: boolean }
    expect(saved.publicIp).toBe('203.0.113.5')
    expect(saved.relayPeers).toEqual(['tcp://relay.example.com:11010'])

    const cleared = await host.updateSettings({ manualPublicIp: '' })
    expect(cleared.manualPublicIp).toBeNull()
    await host.dispose()
  })

  it('refuses a public address with a scheme, port or path', async () => {
    const host = makeRoom({ tunnel: hostTunnel() })
    await expect(
      host.updateSettings({ manualPublicIp: 'tcp://1.2.3.4:25565' }),
    ).rejects.toMatchObject({ code: 'INVITE_INVALID' })
    // A loopback address would produce an invite EasyTier can never dial.
    await expect(
      host.updateSettings({ manualPublicIp: '127.0.0.1' }),
    ).rejects.toMatchObject({ code: 'INVITE_INVALID' })
    await expect(
      host.updateSettings({ relayPeers: ['relay.example.com'] }),
    ).rejects.toMatchObject({ code: 'INVITE_INVALID' })
    await host.dispose()
  })

  it('caps the invite at 4 endpoints and prioritizes user relays over discovered ones', async () => {
    const host = makeRoom({
      tunnel: hostTunnel(),
      publicIp: '198.51.100.7',
      relayPeers: ['tcp://user-one.example:11010', 'tcp://user-two.example:11010'],
    })
    const created = await host.create({ instanceId: 'a', transport: 'auto', consentTunnel: true })
    expect(created.state).toBe('waiting')
    const issued = await host.copyInvite()
    const payload = parseTicket(issued.ticket).payload
    expect(payload.endpoints.length).toBeLessThanOrEqual(MAX_TICKET_ENDPOINTS)
    expect(payload.endpoints.length).toBe(4)
    expect(payload.endpoints.slice(0, 2).map((endpoint) => endpoint.kind)).toEqual(['wan', 'lan'])
    const relays = payload.endpoints.filter((endpoint) => endpoint.kind === 'relay')
    expect(relays).toEqual(
      expect.arrayContaining([
        { kind: 'relay', host: 'user-one.example', port: 11010 },
        { kind: 'relay', host: 'user-two.example', port: 11010 },
      ]),
    )
    await host.dispose()
  })

  it('dials the WAN endpoint before the LAN one when joining', async () => {    const peers: string[] = []
    const refusing: TunnelPort = {
      ensureInstalled: async () => undefined,
      startHost: async () => ({
        pid: null,
        rpcPort: 1,
        peerPort: null,
        localWorldPort: null,
        localControlPort: null,
      }),
      startMember: async (input) => {
        peers.push(input.peer)
        throw new LinkError('TUNNEL_START_FAILED', 'no route')
      },
      addPortForward: async () => undefined,
      stop: async () => undefined,
    }
    const identity = createRoomIdentity({
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 4,
    })
    const issued = issueTicket({
      identity,
      endpoints: [
        { kind: 'wan', host: '203.0.113.9', port: 11010 },
        { kind: 'lan', host: '10.255.255.1', port: 1 },
      ],
      tunnel: { ...tunnel, peerPort: 11010, worldPort: 25565 },
      ttlSeconds: 60,
    })
    const member = makeRoom({ tunnel: refusing })
    await member.join({ ticket: issued.ticket, instanceId: null })

    expect(peers).toEqual(['tcp://203.0.113.9:11010', 'tcp://10.255.255.1:11010'])
  })

  it('tries every relay endpoint in the invite, not only the first one', async () => {
    const peers: string[] = []
    const refusing: TunnelPort = {
      ensureInstalled: async () => undefined,
      startHost: async () => ({
        pid: null,
        rpcPort: 1,
        peerPort: null,
        localWorldPort: null,
        localControlPort: null,
      }),
      startMember: async (input) => {
        peers.push(input.peer)
        throw new LinkError('TUNNEL_START_FAILED', 'no route')
      },
      addPortForward: async () => undefined,
      stop: async () => undefined,
    }
    const identity = createRoomIdentity({
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 4,
    })
    const issued = issueTicket({
      identity,
      endpoints: [
        { kind: 'relay', host: 'relay-one.example', port: 11010 },
        { kind: 'relay', host: 'relay-two.example', port: 11010 },
      ],
      tunnel: { ...tunnel, peerPort: null, worldPort: null, lanControlPort: null, controlPort: 25998 },
      ttlSeconds: 60,
    })
    const member = makeRoom({ tunnel: refusing })
    await member.join({ ticket: issued.ticket, instanceId: null })
    expect(peers).toEqual([
      'tcp://relay-one.example:11010',
      'tcp://relay-two.example:11010',
    ])
  })

  it('retries the control handshake while the sidecar is still opening its port-forward', async () => {
    const identity = createRoomIdentity({
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 4,
    })
    const hostControl = new HostControl({
      code: identity.code,
      token: identity.netSecret,
      hostName: identity.hostName,
      mcVersion: identity.mc.version,
      loader: identity.mc.loader,
      maxMembers: 4,
      log: silentLog,
      heartbeatTimeoutMs: 2_000,
    })
    // The member starts with a port nothing listens on yet; the host control
    // plane opens it ~300ms later, exactly like a real port-forward.
    const port = await findFreePort('127.0.0.1')
    const late = setTimeout(() => {
      void hostControl.listen('127.0.0.1', port)
    }, 300)

    const issued = issueTicket({
      identity,
      endpoints: [{ kind: 'wan', host: '203.0.113.9', port: 11010 }],
      tunnel: { ...tunnel, peerPort: 11010, controlPort: port, lanControlPort: null },
      ttlSeconds: 60,
    })
    const fakeTunnel: TunnelPort = {
      ensureInstalled: async () => undefined,
      startHost: async () => ({
        pid: null,
        rpcPort: 1,
        peerPort: null,
        localWorldPort: null,
        localControlPort: null,
      }),
      startMember: async () => ({
        pid: null,
        rpcPort: 2,
        peerPort: null,
        localWorldPort: null,
        localControlPort: port,
      }),
      addPortForward: async () => undefined,
      stop: async () => undefined,
    }

    const member = makeRoom({ tunnel: fakeTunnel, sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) })
    const joined = await member.join({ ticket: issued.ticket, instanceId: 'a' })
    clearTimeout(late)
    expect(joined.state).toBe('connected')
    expect(joined.transport).toBe('p2p')
    expect(joined.members.some((entry) => entry.role === 'host')).toBe(true)
    await hostControl.close()
  })

  it('previews an invite locally and rejects a loader-version mismatch with host details', async () => {
    const identity = createRoomIdentity({
      hostName: 'h',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
      maxMembers: 2,
    })
    const issued = issueTicket({
      identity,
      endpoints: [{ kind: 'lan', host: '10.0.0.2', port: 25999 }],
      tunnel,
      ttlSeconds: 60,
    })
    const member = makeRoom({
      instance: {
        get: () => ({
          mcVersion: '1.21.1',
          loader: { type: 'neoforge', version: '21.1.267' },
        }),
      },
    })
    const preview = member.previewInvite({ ticket: issued.ticket })
    expect(preview.host).toEqual({
      name: 'h',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
    })
    expect(preview.code).toBe(identity.code)
    expect(member.status()).toBeNull()

    const result = await member.join({ ticket: issued.ticket, instanceId: 'a' })
    expect(result.state).toBe('error')
    expect(result.error?.code).toBe('LOADER_MISMATCH')
    expect(result.error?.details).toMatchObject({
      host: { mcVersion: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.268' },
      local: { loaderVersion: '21.1.267' },
    })
    expect(result.host.loaderVersion).toBe('21.1.268')
  })

  it('treats a legacy invite without loaderVersion as compatible', async () => {
    const identity = createRoomIdentity({
      hostName: 'legacy',
      mcVersion: '1.20.1',
      loader: 'forge',
      maxMembers: 2,
    })
    const issued = issueTicket({
      identity,
      endpoints: [{ kind: 'lan', host: '10.0.0.2', port: 25999 }],
      tunnel,
      ttlSeconds: 60,
    })
    const member = makeRoom({
      instance: {
        get: () => ({
          mcVersion: '1.20.1',
          loader: { type: 'forge', version: '47.2.0' },
        }),
      },
    })
    expect(member.previewInvite({ ticket: issued.ticket }).host.loaderVersion).toBeUndefined()
    // No LAN host listens here, so it ends in an error/fallback — but not a
    // version/loader mismatch from the pre-check.
    const result = await member.join({ ticket: issued.ticket, instanceId: 'a' })
    expect(['VERSION_MISMATCH', 'LOADER_MISMATCH']).not.toContain(result.error?.code)
  })
})
