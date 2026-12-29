import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ScopedLogger } from '../../../kernel/logger'
import { RoomService, type InstancePort, type LaunchPort } from '../room'

/**
 * Opt-in real short-code LAN acceptance (added 2026-12-29).
 *
 * Run with:
 *   $env:MCL_REAL_SHORTCODE='1'; npx vitest run src/main/modules/net/__tests__/real-shortcode-lan.test.ts
 *
 * Real UDP multicast room announcements on port 4446, the real TCP control
 * plane, and a real TCP server standing in for the Minecraft world on a random
 * port. No fake discovery, no fake tunnel, and no fixed 25565 assumption is
 * injected into the member.
 */
const enabled = process.env.MCL_REAL_SHORTCODE === '1'
const describeReal = enabled ? describe : describe.skip

const logLines: string[] = []
const record = (level: string) => (message: string, details?: Record<string, unknown>): void => {
  logLines.push(`${level} ${message} ${JSON.stringify(details ?? {})}`)
}
const log = {
  debug: () => undefined,
  info: record('INFO'),
  warn: record('WARN'),
  error: record('ERROR'),
  fatal: record('FATAL'),
  child: () => log,
} as unknown as ScopedLogger

class RecordingLaunch implements LaunchPort {
  starts: Array<{
    instanceId: string
    accountId: string | null
    server: { host: string; port: number } | null
  }> = []

  onEvent(): () => void {
    return () => undefined
  }

  async start(input: {
    instanceId: string
    accountId: string | null
    server: { host: string; port: number } | null
  }): Promise<{ sessionId: string }> {
    this.starts.push(input)
    return { sessionId: 'e2e-shortcode' }
  }

  status(): { state: string; sessionId: string | null } {
    return { state: 'running', sessionId: 'e2e-shortcode' }
  }
}

const instance: InstancePort = {
  get: () => ({ mcVersion: '1.20.1', loader: { type: 'vanilla' } }),
}

function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = (): void => {
      if (condition()) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout'))
      setTimeout(tick, 25)
    }
    tick()
  })
}

async function startWorldServer(banner: string): Promise<{
  port: number
  connections: () => number
  close: () => Promise<void>
}> {
  let connections = 0
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    connections += 1
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.once('data', () => {
      socket.write(banner)
      socket.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const port = (server.address() as net.AddressInfo).port
  return {
    port,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.close(() => resolve())
      }),
  }
}

function probe(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.setEncoding('utf8')
    let data = ''
    socket.setTimeout(3_000, () => socket.destroy(new Error('probe timeout')))
    socket.once('connect', () => socket.write('ping\n'))
    socket.on('data', (chunk: string) => {
      data += chunk
    })
    socket.once('error', reject)
    socket.once('close', () => resolve(data))
  })
}

describeReal('real short-code LAN end-to-end (opt-in: MCL_REAL_SHORTCODE=1)', () => {
  const roots: string[] = []
  const rooms: RoomService[] = []
  const closers: Array<() => Promise<void>> = []

  const tempRoot = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-shortcode-e2e-'))
    roots.push(dir)
    return dir
  }

  afterEach(async () => {
    for (const room of rooms.splice(0).reverse()) {
      try {
        await room.leave()
      } catch {
        // ignore
      }
    }
    for (const close of closers.splice(0).reverse()) await close()
    for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })

  it(
    'joins a random-port LAN world by six-character code through real multicast discovery',
    async () => {
      const world = await startWorldServer('MCL-E2E-WORLD-OK\n')
      closers.push(world.close)
      const world2 = await startWorldServer('MCL-E2E-WORLD-2-OK\n')
      closers.push(world2.close)
      expect(world.port).not.toBe(25565)

      const launch = new RecordingLaunch()
      const host = new RoomService({
        dataRoot: tempRoot(),
        log,
        launch,
        instance,
        tunnel: null,
        lanIp: '127.0.0.1',
        aliasIp: '127.0.0.55',
        autoProbe: false,
        ticketTtlSeconds: 60,
        heartbeatIntervalMs: 200,
        heartbeatTimeoutMs: 3_000,
      })
      rooms.push(host)
      const created = await host.create({ instanceId: 'e2e-host', transport: 'lan', consentTunnel: false })
      console.log(
        '[real-shortcode] host announced',
        JSON.stringify({ code: created.code, controlPort: created.ports.control, state: created.state }),
      )
      await host.setWorldPort({ port: world.port })

      const memberLaunch = new RecordingLaunch()
      const member = new RoomService({
        dataRoot: tempRoot(),
        log,
        launch: memberLaunch,
        instance,
        tunnel: null,
        lanIp: '127.0.0.1',
        aliasIp: '127.0.0.56',
        autoProbe: false,
        ticketTtlSeconds: 60,
        heartbeatIntervalMs: 200,
        heartbeatTimeoutMs: 3_000,
        shortCodeDiscoveryTimeoutMs: 4_000,
      })
      rooms.push(member)
      const joined = await member.join({ ticket: created.code, instanceId: 'e2e-member' })
      console.log(
        '[real-shortcode] member joined',
        JSON.stringify({
          state: joined.state,
          transport: joined.transport,
          worldPort: joined.world.port,
          members: joined.members.length,
          tunnel: joined.tunnel.state,
          error: joined.error,
        }),
      )
      expect(joined.state).toBe('connected')
      expect(joined.transport).toBe('lan')
      expect(joined.error).toBeNull()
      expect(joined.tunnel.state).toBe('idle')
      expect(joined.world.port).toBe(world.port)
      expect(joined.members).toHaveLength(2)
      await waitFor(() => host.status()?.members.length === 2)

      const entered = await member.enterWorld({ instanceId: 'e2e-member', accountId: null })
      expect(entered.server).toEqual({ host: '127.0.0.1', port: world.port })
      const first = await probe(entered.server.port)
      console.log('[real-shortcode] world probe', JSON.stringify({ port: entered.server.port, reply: first.trim() }))
      expect(first).toContain('MCL-E2E-WORLD-OK')
      expect(world.connections()).toBeGreaterThan(0)
      expect(memberLaunch.starts[0]?.server).toEqual({ host: '127.0.0.1', port: world.port })

      // A later port change (host restarts its LAN world) reaches the member.
      await host.setWorldPort({ port: world2.port })
      await waitFor(() => member.status()?.world.port === world2.port)
      const entered2 = await member.enterWorld({ instanceId: 'e2e-member', accountId: null })
      const second = await probe(entered2.server.port)
      console.log('[real-shortcode] world probe after change', JSON.stringify({ port: entered2.server.port, reply: second.trim() }))
      expect(second).toContain('MCL-E2E-WORLD-2-OK')

      // A code with no LAN announcement must fail without touching any tunnel.
      const stranger = new RoomService({
        dataRoot: tempRoot(),
        log,
        launch: new RecordingLaunch(),
        instance,
        tunnel: null,
        lanIp: '127.0.0.1',
        aliasIp: '127.0.0.57',
        autoProbe: false,
        shortCodeDiscoveryTimeoutMs: 700,
      })
      rooms.push(stranger)
      await expect(stranger.join({ ticket: 'ZZZZZZ', instanceId: null })).rejects.toMatchObject({
        code: 'INVITE_INCOMPLETE',
      })
      console.log(
        '[real-shortcode] unknown code',
        JSON.stringify({ state: stranger.status()?.state, transport: stranger.status()?.transport }),
      )
      expect(stranger.status()?.state).toBe('error')
      expect(stranger.status()?.transport).toBe('none')

      await host.leave()
      await waitFor(() => member.status()?.state === 'error')
      console.log('[real-shortcode] host close observed by member', JSON.stringify({ state: member.status()?.state }))
    },
    60_000,
  )
})
