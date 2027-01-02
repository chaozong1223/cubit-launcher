import crypto from 'node:crypto'
import type { FsPort } from '../../../core/ports'

/**
 * Terminology glossary: a small built-in Minecraft base table merged with
 * high-frequency, stable terms extracted from aligned local `en_us` ↔ CFPA
 * `zh_cn` entries (same key, seen at least twice with one consistent Chinese
 * rendering). Entries are persisted with a content-derived version that is
 * part of every machine-translation cache key.
 */

export const BASE_GLOSSARY: Record<string, string> = {
  Item: '物品',
  Items: '物品',
  Block: '方块',
  Blocks: '方块',
  Health: '生命值',
  Damage: '伤害',
  Armor: '盔甲',
  Sword: '剑',
  Swords: '剑',
  Pickaxe: '镐',
  Axe: '斧',
  Shovel: '锹',
  Hoe: '锄',
  Bow: '弓',
  Arrow: '箭',
  Arrows: '箭',
  Shield: '盾牌',
  Helmet: '头盔',
  Chestplate: '胸甲',
  Leggings: '护腿',
  Boots: '靴子',
  Ingot: '锭',
  Ingots: '锭',
  Ore: '矿石',
  Dust: '粉末',
  Nugget: '粒',
  Stick: '木棍',
  Sticks: '木棍',
  Planks: '木板',
  Log: '原木',
  Stone: '石头',
  Dirt: '泥土',
  Sand: '沙子',
  Gravel: '沙砾',
  Glass: '玻璃',
  Coal: '煤炭',
  Iron: '铁',
  Gold: '金',
  Diamond: '钻石',
  Emeralds: '绿宝石',
  Emerald: '绿宝石',
  Redstone: '红石',
  Netherite: '下界合金',
  Nether: '下界',
  Boss: '首领',
  Mana: '魔力',
  Energy: '能量',
  Upgrade: '升级',
  Tier: '等级',
  Effect: '效果',
  Potion: '药水',
  Enchantment: '附魔',
  Cooldown: '冷却',
  Stack: '堆叠',
  Slot: '槽位',
  Recipe: '配方',
  Crafting: '合成',
  Smelting: '熔炼',
  Mining: '挖掘',
  Attack: '攻击',
  Defense: '防御',
  Speed: '速度',
  Range: '范围',
  Critical: '暴击',
  Experience: '经验',
  Level: '等级',
  Spawn: '生成',
  Biome: '生物群系',
  Dimension: '维度',
  Ability: '技能',
  Talent: '天赋',
  Quest: '任务',
  Achievement: '成就',
  Key: '钥匙',
  Chest: '箱子',
  Furnace: '熔炉',
  Anvil: '铁砧',
}

export interface GlossaryPair {
  key: string
  en: string
  zh: string
}

export interface GlossaryFile {
  version: string
  entries: Record<string, string>
}

function isCandidate(en: string, zh: string): boolean {
  if (en.length < 2 || en.length > 40) return false
  if (zh.length < 1 || zh.length > 24) return false
  if (en === zh) return false
  if (!/^[A-Za-z][A-Za-z0-9 '\-]*$/.test(en)) return false
  if (en.trim().split(/\s+/).length > 4) return false
  // Anything carrying formatting characters would fight the placeholder guard.
  if (/[%{}§\\]/.test(en) || /[%{}§\\]/.test(zh)) return false
  return true
}

/** Extract stable terms from aligned community pairs (same key, en ↔ zh). */
export function extractGlossary(pairs: GlossaryPair[]): Record<string, string> {
  const stats = new Map<string, { count: number; zh: string; consistent: boolean }>()
  for (const pair of pairs) {
    const en = pair.en.trim()
    const zh = pair.zh.trim()
    if (!isCandidate(en, zh)) continue
    const existing = stats.get(en)
    if (!existing) {
      stats.set(en, { count: 1, zh, consistent: true })
    } else {
      existing.count += 1
      if (existing.zh !== zh) existing.consistent = false
    }
  }
  const entries: Record<string, string> = {}
  for (const [en, stat] of stats) {
    if (stat.count >= 2 && stat.consistent) entries[en] = stat.zh
  }
  return entries
}

export function glossaryVersionOf(entries: Record<string, string>): string {
  const sorted: Record<string, string> = {}
  for (const key of Object.keys(entries).sort()) sorted[key] = entries[key]
  const hash = crypto.createHash('sha256').update(JSON.stringify(sorted)).digest('hex')
  return `g-${hash.slice(0, 12)}`
}

export function buildGlossary(pairs: GlossaryPair[]): GlossaryFile {
  const extracted = extractGlossary(pairs)
  const entries: Record<string, string> = { ...extracted, ...BASE_GLOSSARY }
  return { version: glossaryVersionOf(entries), entries }
}

export function loadGlossary(fs: FsPort, file: string): GlossaryFile | null {
  try {
    if (!fs.exists(file)) return null
    const parsed = JSON.parse(fs.readText(file)) as { version?: unknown; entries?: unknown }
    if (typeof parsed.version !== 'string' || !parsed.entries || typeof parsed.entries !== 'object') {
      return null
    }
    const entries: Record<string, string> = {}
    for (const [key, value] of Object.entries(parsed.entries as Record<string, unknown>)) {
      if (typeof value === 'string' && value.length > 0) entries[key] = value
    }
    const version = glossaryVersionOf(entries)
    return { version, entries }
  } catch {
    return null
  }
}

export function saveGlossary(fs: FsPort, file: string, glossary: GlossaryFile): void {
  fs.writeTextAtomic(file, `${JSON.stringify(glossary, null, 2)}\n`)
}
