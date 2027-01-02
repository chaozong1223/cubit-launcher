/**
 * Minecraft version → resource pack format.
 *
 * Values follow the vanilla resource pack format table. `supportedFormats` is
 * only emitted for 1.20.2+ (the field the client understands to accept a pack
 * built for a sibling patch version).
 */

export interface PackFormatInfo {
  /** pack.mcmeta `pack.pack_format` */
  packFormat: number
  /** Optional `supported_formats` range (1.20.2+). */
  supportedFormats?: [number, number]
}

function parseVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), match[3] ? Number(match[3]) : 0]
}

export function resourcePackFormat(mcVersion: string | null | undefined): PackFormatInfo | null {
  if (!mcVersion) return null
  const version = parseVersion(mcVersion)
  if (!version) return null
  const [major, minor, patch] = version
  if (major !== 1) return null

  if (minor <= 8) return { packFormat: 2 }
  if (minor <= 12) return { packFormat: 3 }
  if (minor === 13 || minor === 14) return { packFormat: 4 }
  if (minor === 15) return { packFormat: 5 }
  if (minor === 16) {
    return patch >= 2 ? { packFormat: 6 } : { packFormat: 5 }
  }
  if (minor === 17) return { packFormat: 7 }
  if (minor === 18) return { packFormat: 8 }
  if (minor === 19) {
    if (patch <= 2) return { packFormat: 9 }
    if (patch === 3) return { packFormat: 12 }
    return { packFormat: 13 }
  }
  if (minor === 20) {
    if (patch <= 1) return { packFormat: 15 }
    if (patch === 2) return { packFormat: 18, supportedFormats: [18, 22] }
    if (patch <= 4) return { packFormat: 22, supportedFormats: [18, 22] }
    return { packFormat: 32, supportedFormats: [32, 32] }
  }
  if (minor === 21) {
    if (patch <= 1) return { packFormat: 34, supportedFormats: [34, 34] }
    if (patch <= 3) return { packFormat: 42, supportedFormats: [42, 42] }
    if (patch === 4) return { packFormat: 46, supportedFormats: [46, 46] }
    return { packFormat: 55, supportedFormats: [55, 55] }
  }
  return null
}
