import dgram from 'node:dgram'
import os from 'node:os'
import type { ScopedLogger } from '../../kernel/logger'

/**
 * LAN room announcements for six-character short codes.
 *
 * Short codes are LAN-only discovery keys (docs/04 §6.2.1). While a room is
 * open the host multicasts a small JSON datagram (no secret, no ticket) on the
 * local network so a member who only typed six characters can find the room's
 * LAN control port. The announcement is plaintext and carries no EasyTier
 * network secret: cross-network joins still need the full signed `MCL1.`
 * ticket. Anyone on the same LAN who can receive this multicast learns the code
 * and can join the LAN control plane; treat that as the Minecraft LAN trust
 * boundary, not as a secret channel.
 */

export const ROOM_DISCOVERY_GROUP = '224.0.2.60'
export const ROOM_DISCOVERY_PORT = 4446
export const ROOM_ANNOUNCE_PROTOCOL = 'mcl-room/1'
export const ROOM_ANNOUNCE_INTERVAL_MS = 1_000
const MAX_ANNOUNCE_BYTES = 1_024

export interface RoomAnnouncement {
  code: string
  host: string
  controlPort: number
  hostName: string
  mcVersion: string
  loader: string
  /** Optional loader build; legacy announcements omit it. */
  loaderVersion?: string | null
  maxMembers: number
}

const CODE_PATTERN = /^[0-9A-HJKMNP-TV-Z]{6}$/

export function encodeRoomAnnouncement(announcement: RoomAnnouncement): string {
  return JSON.stringify({
    mcl: ROOM_ANNOUNCE_PROTOCOL,
    code: announcement.code,
    host: announcement.host,
    controlPort: announcement.controlPort,
    hostName: announcement.hostName,
    mcVersion: announcement.mcVersion,
    loader: announcement.loader,
    ...(announcement.loaderVersion ? { loaderVersion: announcement.loaderVersion } : {}),
    maxMembers: announcement.maxMembers,
  })
}

export function parseRoomAnnouncement(raw: Buffer | string): RoomAnnouncement | null {
  if (raw.length > MAX_ANNOUNCE_BYTES) return null
  let value: unknown
  try {
    value = JSON.parse(String(raw))
  } catch {
    return null
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (record.mcl !== ROOM_ANNOUNCE_PROTOCOL) return null
  if (typeof record.code !== 'string' || !CODE_PATTERN.test(record.code)) return null
  if (typeof record.host !== 'string' || record.host.length === 0 || record.host.length > 255) return null
  const controlPort = Number(record.controlPort)
  if (!Number.isInteger(controlPort) || controlPort < 1 || controlPort > 65535) return null
  if (typeof record.hostName !== 'string' || record.hostName.length === 0 || record.hostName.length > 32) return null
  if (typeof record.mcVersion !== 'string' || record.mcVersion.length === 0 || record.mcVersion.length > 64) return null
  if (typeof record.loader !== 'string' || record.loader.length === 0 || record.loader.length > 32) return null
  if (
    record.loaderVersion !== undefined &&
    record.loaderVersion !== null &&
    (typeof record.loaderVersion !== 'string' ||
      record.loaderVersion.length === 0 ||
      record.loaderVersion.length > 64)
  ) {
    return null
  }
  const maxMembers = Number(record.maxMembers)
  if (!Number.isInteger(maxMembers) || maxMembers < 2 || maxMembers > 8) return null
  return {
    code: record.code,
    host: record.host,
    controlPort,
    hostName: record.hostName,
    mcVersion: record.mcVersion,
    loader: record.loader,
    ...(typeof record.loaderVersion === 'string' ? { loaderVersion: record.loaderVersion } : {}),
    maxMembers,
  }
}

function multicastInterfaces(): string[] {
  const addresses: string[] = []
  try {
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address)
      }
    }
  } catch {
    // best effort; the default interface still gets the announcement
  }
  return addresses
}

export interface RoomAnnouncerOptions {
  port?: number
  group?: string
  intervalMs?: number
}

/** Best-effort periodic LAN announcement; failures never break the room. */
export class RoomAnnouncer {
  private socket: dgram.Socket | null = null
  private timer: NodeJS.Timeout | null = null
  private announcement: RoomAnnouncement | null = null

  constructor(
    private readonly log: ScopedLogger,
    private readonly options: RoomAnnouncerOptions = {},
  ) {}

  start(announcement: RoomAnnouncement): void {
    this.announcement = { ...announcement }
    if (this.socket) return
    try {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      this.socket = socket
      socket.on('error', (error) => {
        this.log.debug('room announce socket unavailable', { message: error.message })
        this.stop()
      })
      socket.bind(0, '0.0.0.0', () => {
        if (this.socket !== socket) return
        try {
          socket.setMulticastTTL(1)
          socket.setMulticastLoopback(true)
        } catch {
          // best effort
        }
        this.send()
        const interval = this.options.intervalMs ?? ROOM_ANNOUNCE_INTERVAL_MS
        this.timer = setInterval(() => this.send(), interval)
        this.timer.unref?.()
      })
    } catch (error) {
      this.log.debug('room announce unavailable', {
        message: error instanceof Error ? error.message : String(error),
      })
      this.socket = null
    }
  }

  update(announcement: RoomAnnouncement): void {
    this.announcement = { ...announcement }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    const socket = this.socket
    this.socket = null
    if (socket) {
      try {
        socket.close()
      } catch {
        // already closed
      }
    }
    this.announcement = null
  }

  private send(): void {
    const socket = this.socket
    const announcement = this.announcement
    if (!socket || !announcement) return
    const payload = Buffer.from(encodeRoomAnnouncement(announcement), 'utf8')
    const port = this.options.port ?? ROOM_DISCOVERY_PORT
    const group = this.options.group ?? ROOM_DISCOVERY_GROUP
    const interfaces = multicastInterfaces()
    if (interfaces.length === 0) {
      try {
        socket.send(payload, port, group, () => undefined)
      } catch {
        // best effort
      }
      return
    }
    for (const address of interfaces) {
      try {
        socket.setMulticastInterface(address)
      } catch {
        // fall back to the default interface
      }
      try {
        socket.send(payload, port, group, (error) => {
          if (error) this.log.debug('room announce send failed', { address, message: error.message })
        })
      } catch {
        // try the next interface
      }
    }
  }
}

export interface DiscoverRoomOptions {
  timeoutMs?: number
  port?: number
  group?: string
  log?: ScopedLogger
}

/**
 * Listen for a LAN announcement matching `code` and resolve the first hit, or
 * null after `timeoutMs`. The caller must re-validate the announced host with
 * the LAN target policy before dialling it.
 */
export function discoverRoomByCode(
  code: string,
  options: DiscoverRoomOptions = {},
): Promise<RoomAnnouncement | null> {
  const wanted = String(code).trim().toUpperCase()
  const timeoutMs = options.timeoutMs ?? 2_000
  const port = options.port ?? ROOM_DISCOVERY_PORT
  const group = options.group ?? ROOM_DISCOVERY_GROUP
  return new Promise((resolve) => {
    let settled = false
    let socket: dgram.Socket | null = null
    const finish = (found: RoomAnnouncement | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket?.close()
      } catch {
        // already closed
      }
      resolve(found)
    }
    const timer = setTimeout(() => finish(null), timeoutMs)
    timer.unref?.()
    try {
      socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    } catch (error) {
      options.log?.debug('room discovery socket unavailable', {
        message: error instanceof Error ? error.message : String(error),
      })
      finish(null)
      return
    }
    socket.on('error', (error) => {
      options.log?.debug('room discovery error', { message: error.message })
      finish(null)
    })
    socket.on('message', (message) => {
      const announcement = parseRoomAnnouncement(message)
      if (!announcement || announcement.code !== wanted) return
      finish(announcement)
    })
    socket.bind(port, '0.0.0.0', () => {
      if (settled || !socket) return
      const join = (iface?: string): void => {
        try {
          socket!.addMembership(group, iface)
        } catch (error) {
          options.log?.debug('room discovery membership unavailable', {
            iface: iface ?? 'default',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
      join()
      for (const address of multicastInterfaces()) join(address)
      try {
        socket.setMulticastLoopback(true)
      } catch {
        // best effort
      }
    })
  })
}
