import path from 'node:path'
import type { FsPort } from '../../../core/ports'
import { createStoredZip, type ZipWriteEntry } from '../../../core/zip/writer'
import { AppError } from '@shared/errors'
import { CFPA_LICENSE, CFPA_LICENSE_URL, CFPA_SOURCE_URL } from './cfpa'
import { serializeLang, type LangFormat } from './lang'
import { resourcePackFormat } from './packFormat'

/** Generated resource pack name / options.txt id (ASCII, stable). */
export const I18N_PACK_FILE = 'CubitAutoZhCn.zip'
export const I18N_PACK_ID = `file/${I18N_PACK_FILE}`

export interface PackNamespaceOutput {
  ns: string
  entries: Record<string, string>
}

export interface BuildPackInput {
  mcVersion: string
  namespaces: PackNamespaceOutput[]
  /** Serialized as `cubit-i18n-report.json` inside the pack. */
  report: unknown
  /** Attach CFPA attribution/license notice when any community string is used. */
  includeCfpa: boolean
  /** Optional fixed timestamp (tests). */
  now?: Date
}

export interface BuiltPack {
  buffer: Buffer
  packFormat: number
  format: LangFormat
}

export function cfpaLicenseText(): string {
  return [
    '本资源包中的部分中文译文来自 CFPA 社区汉化资源包（CFPAOrg/Minecraft-Mod-Language-Package）。',
    `来源：${CFPA_SOURCE_URL}`,
    `许可：${CFPA_LICENSE}（${CFPA_LICENSE_URL}）`,
    '本资源包中由 CFPA 译文衍生的部分同样按 CC BY-NC-SA 4.0 共享；请勿用于商业用途。',
    '机器翻译部分由用户自行配置的翻译服务生成，仅供参考。',
    '',
  ].join('\n')
}

export function buildResourcePack(input: BuildPackInput): BuiltPack {
  const formatInfo = resourcePackFormat(input.mcVersion)
  if (!formatInfo) {
    throw new AppError(
      'MODS.I18N_PACK_FORMAT',
      `无法为 Minecraft ${input.mcVersion || '未知版本'} 生成资源包（未知的 pack_format）`,
    )
  }
  // 1.13+ (pack_format 4+) uses JSON language files; older versions use .lang.
  const format: LangFormat = formatInfo.packFormat >= 4 ? 'json' : 'lang'
  const entries: ZipWriteEntry[] = []
  const mcmeta: Record<string, unknown> = {
    pack_format: formatInfo.packFormat,
    description: 'Cubit 自动汉化：社区译文 + 机翻（按 key 合并，不修改模组文件）',
  }
  if (formatInfo.supportedFormats) {
    mcmeta.supported_formats = formatInfo.supportedFormats
  }
  entries.push({
    name: 'pack.mcmeta',
    data: Buffer.from(`${JSON.stringify({ pack: mcmeta }, null, 2)}\n`, 'utf8'),
  })
  for (const namespace of input.namespaces) {
    const keys = Object.keys(namespace.entries).filter(
      (key) => typeof namespace.entries[key] === 'string' && namespace.entries[key].length > 0,
    )
    if (keys.length === 0) continue
    const filtered: Record<string, string> = {}
    for (const key of keys.sort()) filtered[key] = namespace.entries[key]
    entries.push({
      name: `assets/${namespace.ns}/lang/${format === 'json' ? 'zh_cn.json' : 'zh_cn.lang'}`,
      data: Buffer.from(serializeLang(filtered, format), 'utf8'),
    })
  }
  entries.push({
    name: 'cubit-i18n-report.json',
    data: Buffer.from(`${JSON.stringify(input.report, null, 2)}\n`, 'utf8'),
  })
  if (input.includeCfpa) {
    entries.push({ name: 'LICENSE-CFPA.txt', data: Buffer.from(cfpaLicenseText(), 'utf8') })
  }
  const buffer = createStoredZip(entries, input.now ? { now: input.now } : {})
  return { buffer, packFormat: formatInfo.packFormat, format }
}

export interface WrittenPack {
  path: string
  replaced: boolean
}

/** Atomically write `<gameDir>/resourcepacks/CubitAutoZhCn.zip`. */
export function writeResourcePack(fs: FsPort, gameDir: string, buffer: Buffer): WrittenPack {
  const dir = path.join(gameDir, 'resourcepacks')
  const target = path.join(dir, I18N_PACK_FILE)
  fs.mkdirp(dir)
  const existed = fs.exists(target)
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`
  fs.writeBytes(temp, buffer)
  try {
    fs.rename(temp, target)
  } catch (error) {
    try {
      fs.remove(temp)
    } catch {
      // ignore
    }
    throw error
  }
  return { path: target, replaced: existed }
}
