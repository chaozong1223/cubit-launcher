import { describe, expect, it } from 'vitest'
import type { ScopedLogger } from '../../../kernel/logger'
import {
  RoomAnnouncer,
  discoverRoomByCode,
  encodeRoomAnnouncement,
  parseRoomAnnouncement,
  type RoomAnnouncement,
} from '../lan-announce'

const silentLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as unknown as ScopedLogger

const announcement: RoomAnnouncement = {
  code: 'A3K9QZ',
  host: '127.0.0.1',
  controlPort: 25999,
  hostName: '房主',
  mcVersion: '1.20.1',
  loader: 'vanilla',
  maxMembers: 4,
}

describe('LAN room announcements', () => {
  it('round-trips a valid announcement and rejects malformed packets', () => {
    expect(parseRoomAnnouncement(encodeRoomAnnouncement(announcement))).toEqual(announcement)
    expect(parseRoomAnnouncement('not json')).toBeNull()
    expect(parseRoomAnnouncement(JSON.stringify({ mcl: 'other', code: 'A3K9QZ' }))).toBeNull()
    expect(parseRoomAnnouncement(JSON.stringify({ ...announcement, mcl: 'mcl-room/1', code: 'abc' }))).toBeNull()
    expect(parseRoomAnnouncement(JSON.stringify({ ...announcement, mcl: 'mcl-room/1', controlPort: 0 }))).toBeNull()
    expect(parseRoomAnnouncement(JSON.stringify({ ...announcement, mcl: 'mcl-room/1', maxMembers: 99 }))).toBeNull()
  })

  it('carries an optional loaderVersion and still accepts legacy announcements without it', () => {
    const withVersion: RoomAnnouncement = {
      ...announcement,
      mcVersion: '1.21.1',
      loader: 'neoforge',
      loaderVersion: '21.1.268',
    }
    expect(parseRoomAnnouncement(encodeRoomAnnouncement(withVersion))).toEqual(withVersion)
    // Legacy datagrams have no loaderVersion field at all.
    const legacy = parseRoomAnnouncement(JSON.stringify({
      mcl: 'mcl-room/1',
      code: announcement.code,
      host: announcement.host,
      controlPort: announcement.controlPort,
      hostName: announcement.hostName,
      mcVersion: announcement.mcVersion,
      loader: announcement.loader,
      maxMembers: announcement.maxMembers,
    }))
    expect(legacy).toEqual(announcement)
    expect(legacy?.loaderVersion).toBeUndefined()
    expect(
      parseRoomAnnouncement(JSON.stringify({ ...withVersion, loaderVersion: 'x'.repeat(65) })),
    ).toBeNull()
  })

  it('announces a room and finds it by code over UDP multicast', async () => {
    const port = 4466
    const announcer = new RoomAnnouncer(silentLog, { port, intervalMs: 100 })
    announcer.start(announcement)
    try {
      const found = await discoverRoomByCode('A3K9QZ', { port, timeoutMs: 3_000 })
      expect(found).toEqual(announcement)
      expect(await discoverRoomByCode('B3K9QZ', { port, timeoutMs: 250 })).toBeNull()
    } finally {
      announcer.stop()
    }
  })
})
