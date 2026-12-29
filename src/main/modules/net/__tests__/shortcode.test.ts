import { describe, expect, it } from 'vitest'
import { createRoomIdentity } from '../ticket'
import { deriveLanJoinSecret, normalizeShortCode } from '../shortcode'

describe('six-character LAN room codes', () => {
  it('accepts the display form, lowercase and stray spaces', () => {
    expect(normalizeShortCode('A3K9QZ')).toBe('A3K9QZ')
    expect(normalizeShortCode('mcl-a3k9qz')).toBe('A3K9QZ')
    expect(normalizeShortCode(' a3k9 qz ')).toBe('A3K9QZ')
  })

  it('rejects wrong lengths and characters Crockford excludes', () => {
    expect(normalizeShortCode('A3K9Q')).toBeNull()
    expect(normalizeShortCode('A3K9QZZ')).toBeNull()
    expect(normalizeShortCode('A3K9QI')).toBeNull()
    expect(normalizeShortCode('A3K9QL')).toBeNull()
    expect(normalizeShortCode('A3K9QO')).toBeNull()
    expect(normalizeShortCode('A3K9QU')).toBeNull()
    expect(normalizeShortCode('MCL1.A3K9QZ')).toBeNull()
  })

  it('derives a stable 32-byte LAN-only control token from the code', () => {
    const a = deriveLanJoinSecret('A3K9QZ')
    const b = deriveLanJoinSecret('a3k9qz')
    expect(a).toHaveLength(32)
    expect(a.equals(b)).toBe(true)
    expect(a.equals(deriveLanJoinSecret('B3K9QZ'))).toBe(false)
  })

  it('gives every room a random network secret, never one derived from the code', () => {
    const first = createRoomIdentity({
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'forge',
      maxMembers: 4,
    })
    const second = createRoomIdentity({
      hostName: 'host',
      mcVersion: '1.20.1',
      loader: 'forge',
      maxMembers: 4,
    })
    expect(first.netSecret).toHaveLength(32)
    expect(first.netSecret.equals(deriveLanJoinSecret(first.code))).toBe(false)
    expect(first.netSecret.equals(second.netSecret)).toBe(false)
  })
})
