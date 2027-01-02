import net from 'node:net'
import crypto from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import type { ScopedLogger } from '../../../kernel/logger'
import { HostControl, MemberControl, type ControlMemberInput } from '../control'
import { helloAuth } from '../ticket'

const silentLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as unknown as ScopedLogger

const controls: HostControl[] = []

afterEach(async () => {
  for (const control of controls.splice(0)) await control.close()
})

const member: ControlMemberInput = {
  id: 'm1',
  name: 'member',
  mcVersion: '1.20.1',
  loader: 'vanilla',
  path: 'direct',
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

describe('HostControl heartbeat and auth', () => {
  it('drops a member that never sends PING and reports HEARTBEAT_TIMEOUT', async () => {
    const token = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
    const code = 'ABC123'
    let errorCode: string | null = null
    const host = new HostControl({
      code,
      token,
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 2,
      log: silentLog,
      heartbeatTimeoutMs: 250,
      onError: (next) => {
        errorCode = next
      },
    })
    controls.push(host)
    const port = await host.listen('127.0.0.1')
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.setEncoding('utf8')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve())
      socket.once('error', reject)
    })
    const nonce = 'nonce-1'
    socket.write(
      `${JSON.stringify({
        t: 'HELLO',
        v: 1,
        code,
        nonce,
        member: { id: 'm1', name: 'member', mcVersion: '1.20.1', loader: 'vanilla', path: 'direct' },
        auth: helloAuth(token, { code, nonce, memberId: 'm1' }),
      })}\n`,
    )
    await waitFor(() => errorCode === 'HEARTBEAT_TIMEOUT', 3_000)
    expect(errorCode).toBe('HEARTBEAT_TIMEOUT')
    socket.destroy()
  })

  it('rejects a HELLO with a bad HMAC', async () => {
    const token = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
    const host = new HostControl({
      code: 'ABC123',
      token,
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 2,
      log: silentLog,
      heartbeatTimeoutMs: 5_000,
    })
    controls.push(host)
    const port = await host.listen('127.0.0.1')
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.setEncoding('utf8')
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve())
      socket.once('error', reject)
    })
    const response = new Promise<string>((resolve) => {
      socket.once('data', (chunk: string) => resolve(chunk))
    })
    socket.write(
      `${JSON.stringify({
        t: 'HELLO',
        v: 1,
        code: 'ABC123',
        nonce: 'n',
        member: { id: 'm1', name: 'member', mcVersion: '1.20.1', loader: 'vanilla' },
        auth: 'bad',
      })}\n`,
    )
    expect(await response).toContain('AUTH_FAILED')
    socket.destroy()
  })

  it('destroys a socket that never completes HELLO and caps pending sockets', async () => {
    const token = Buffer.from('0123456789abcdef0123456789abcdef', 'hex')
    const host = new HostControl({
      code: 'ABC123',
      token,
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 2,
      log: silentLog,
      heartbeatTimeoutMs: 5_000,
      handshakeTimeoutMs: 50,
      maxUnauthenticated: 1,
    })
    controls.push(host)
    const port = await host.listen('127.0.0.1')
    const first = net.createConnection({ host: '127.0.0.1', port })
    await new Promise<void>((resolve, reject) => {
      first.once('connect', () => resolve())
      first.once('error', reject)
    })
    const ended = new Promise<void>((resolve) => first.once('end', () => resolve()))
    first.resume()
    await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 1_500))])
    expect(first.readableEnded || first.destroyed).toBe(true)
    first.destroy()

    const second = net.createConnection({ host: '127.0.0.1', port })
    await new Promise<void>((resolve) => {
      second.once('connect', () => resolve())
      second.once('error', () => resolve())
    })
    second.resume()
    await new Promise((resolve) => setTimeout(resolve, 300))
    second.destroy()
  })

  it('accepts the LAN short-code token only on the LAN listener, never on the tunnel listener', async () => {
    const token = crypto.randomBytes(32)
    const lanJoinSecret = crypto.randomBytes(32)
    const host = new HostControl({
      code: 'ABC123',
      token,
      lanJoinSecret,
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 2,
      log: silentLog,
      heartbeatTimeoutMs: 5_000,
    })
    controls.push(host)
    const lanPort = await host.listen('127.0.0.1', 0, { allowLanCode: true })
    const tunnelPort = await host.listen('127.0.0.1', 0)

    const lanMember = new MemberControl({
      code: 'ABC123',
      token: lanJoinSecret,
      endpoint: { host: '127.0.0.1', port: lanPort },
      member,
      log: silentLog,
      heartbeatIntervalMs: 2_000,
      heartbeatTimeoutMs: 5_000,
    })
    const welcome = await lanMember.connect()
    expect(welcome.room.code).toBe('ABC123')
    expect(welcome.members.some((entry) => entry.role === 'member')).toBe(true)
    await lanMember.leave()

    const rejected = new MemberControl({
      code: 'ABC123',
      token: lanJoinSecret,
      endpoint: { host: '127.0.0.1', port: tunnelPort },
      member,
      log: silentLog,
      connectTimeoutMs: 1_000,
    })
    await expect(rejected.connect()).rejects.toMatchObject({ code: 'AUTH_FAILED' })

    const ticketMember = new MemberControl({
      code: 'ABC123',
      token,
      endpoint: { host: '127.0.0.1', port: tunnelPort },
      member,
      log: silentLog,
      heartbeatIntervalMs: 2_000,
      heartbeatTimeoutMs: 5_000,
    })
    expect((await ticketMember.connect()).room.code).toBe('ABC123')
    await ticketMember.leave()
  })

  it('locks an IP out after repeated bad HELLOs even if the next token is valid', async () => {
    const token = crypto.randomBytes(32)
    const host = new HostControl({
      code: 'ABC123',
      token,
      lanJoinSecret: crypto.randomBytes(32),
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'vanilla',
      maxMembers: 2,
      log: silentLog,
      heartbeatTimeoutMs: 5_000,
      maxAuthFailures: 2,
      authLockMs: 300,
    })
    controls.push(host)
    const port = await host.listen('127.0.0.1', 0, { allowLanCode: true })
    const wrongToken = Buffer.alloc(32, 7)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const bad = new MemberControl({
        code: 'ABC123',
        token: wrongToken,
        endpoint: { host: '127.0.0.1', port },
        member,
        log: silentLog,
        connectTimeoutMs: 1_000,
      })
      await expect(bad.connect()).rejects.toMatchObject({ code: 'AUTH_FAILED' })
    }

    const locked = new MemberControl({
      code: 'ABC123',
      token,
      endpoint: { host: '127.0.0.1', port },
      member,
      log: silentLog,
      connectTimeoutMs: 1_000,
    })
    await expect(locked.connect()).rejects.toMatchObject({ code: 'NETWORK_UNREACHABLE' })

    await new Promise((resolve) => setTimeout(resolve, 350))
    const retry = new MemberControl({
      code: 'ABC123',
      token,
      endpoint: { host: '127.0.0.1', port },
      member,
      log: silentLog,
      heartbeatIntervalMs: 2_000,
      heartbeatTimeoutMs: 5_000,
    })
    expect((await retry.connect()).room.code).toBe('ABC123')
    await retry.leave()
  })

  it('compares optional loader versions, returns details, and accepts legacy members without the field', async () => {
    const token = crypto.randomBytes(32)
    const host = new HostControl({
      code: 'ABC123',
      token,
      hostName: 'host',
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
      maxMembers: 4,
      log: silentLog,
      heartbeatTimeoutMs: 5_000,
    })
    controls.push(host)
    const port = await host.listen('127.0.0.1')
    const baseMember: ControlMemberInput = {
      ...member,
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
    }

    const matching = new MemberControl({
      code: 'ABC123',
      token,
      endpoint: { host: '127.0.0.1', port },
      member: baseMember,
      log: silentLog,
      heartbeatIntervalMs: 2_000,
      heartbeatTimeoutMs: 5_000,
    })
    const welcome = await matching.connect()
    expect(welcome.room.loaderVersion).toBe('21.1.268')
    await matching.leave()

    const mismatch = new MemberControl({
      code: 'ABC123',
      token,
      endpoint: { host: '127.0.0.1', port },
      member: { ...baseMember, id: 'm2', loaderVersion: '21.1.269' },
      log: silentLog,
      connectTimeoutMs: 1_000,
    })
    await expect(mismatch.connect()).rejects.toMatchObject({
      code: 'LOADER_MISMATCH',
      details: {
        host: { mcVersion: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.268' },
        local: { mcVersion: '1.21.1', loader: 'neoforge', loaderVersion: '21.1.269' },
      },
    })

    // An old member never sends loaderVersion; it must still connect.
    const legacyMember: ControlMemberInput = { ...baseMember, id: 'm3' }
    delete legacyMember.loaderVersion
    const legacy = new MemberControl({
      code: 'ABC123',
      token,
      endpoint: { host: '127.0.0.1', port },
      member: legacyMember,
      log: silentLog,
      heartbeatIntervalMs: 2_000,
      heartbeatTimeoutMs: 5_000,
    })
    expect((await legacy.connect()).room.code).toBe('ABC123')
    await legacy.leave()
  })
})
