import crypto from 'node:crypto'
import { normalizeCode } from './ticket'

/**
 * Six-character room codes (docs/04 §6.2.1).
 *
 * A six-character Crockford code carries only 30 bits, so it is not a room
 * capability: it exists for display, manual entry and LAN discovery only.
 * Cross-network joins must use the signed `MCL1.` ticket, whose 256-bit network
 * secret is random (ticket.ts). On the LAN the code is turned into a separate
 * HMAC token that only the LAN control listener accepts; that token is never the
 * EasyTier network secret. The LAN announcement is plaintext multicast, so
 * anyone who can receive it on the same LAN can read the code and join (same
 * trust domain as a Minecraft LAN world). The per-IP rate limit only counts
 * failed HELLO handshakes; it is not a boundary against LAN eavesdroppers or
 * impostors.
 */

export const SHORT_CODE_LENGTH = 6

/** Separate salt for the LAN-only control-plane token; never a tunnel key. */
const LAN_JOIN_SALT = 'mc-launcher/lan-join/v1'

/**
 * Returns the canonical six-character code, or null when the input is not one.
 * Accepts pasted whitespace and the display form `MCL-XXXXXX`.
 */
export function normalizeShortCode(input: string): string | null {
  // Accept the display form `MCL-XXXXXX` as well as a bare code.
  const stripped = String(input ?? '')
    .trim()
    .replace(/^mcl[-_\s]+/i, '')
  const cleaned = normalizeCode(stripped)
  return cleaned.length === SHORT_CODE_LENGTH ? cleaned : null
}

/**
 * LAN-only control-plane token derived from the six-character code. It is
 * accepted only on the host's LAN control listener (never on the tunnel/alias
 * listener) and never used as the EasyTier network secret.
 */
export function deriveLanJoinSecret(code: string): Buffer {
  const canonical = normalizeShortCode(code) ?? code.toUpperCase()
  return crypto.createHmac('sha256', LAN_JOIN_SALT).update(canonical).digest()
}
