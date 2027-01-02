import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { nodeFsPort } from '../../../../core/ports'
import { listModJars, readModBundle } from '../archive'
import {
  CFPA_LICENSE,
  CFPA_LICENSE_URL,
  CFPA_SOURCE_URL,
  cfpaPaths,
  md5Hex,
  resolveCfpa,
  resolveCfpaChoice,
} from '../cfpa'

/**
 * Opt-in real-world check (MCL_REAL_I18N=1):
 * downloads the official CFPA 1.20 pack (verified against its release MD5) and
 * measures built-in / community coverage over the two real mod folders.
 * Read-only against those folders; the CFPA cache lives in a temp dir.
 */
const REAL_DIRS = [
  'E:\\MC\\.minecraft\\versions\\1-2\\mods',
  'E:\\MC\\.minecraft\\versions\\Immersive Fight 4.2.3\\mods',
]
const enabled = process.env.MCL_REAL_I18N === '1'

;(enabled ? describe : describe.skip)('real mod scan with the official CFPA 1.20 pack', () => {
  it('downloads/verifies the official pack and reports coverage for real mod folders', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-i18n-real-'))
    try {
      const fsPort = nodeFsPort()
      // MCL_REAL_CFPA_ZIP lets the scan reuse a previously downloaded CFPA
      // 1.20 pack when the network blocks GitHub (the MD5 is computed and
      // recorded; the live download path verifies against the release .md5).
      const localZip = process.env.MCL_REAL_CFPA_ZIP
      const now = Date.now()
      let cfpa
      if (localZip && fs.existsSync(localZip)) {
        const bytes = fs.readFileSync(localZip)
        const choice = resolveCfpaChoice('1.20.1', 'forge')
        if (!choice) throw new Error('no CFPA asset choice for 1.20.1 forge')
        const paths = cfpaPaths(dataRoot, choice)
        fs.mkdirSync(paths.dir, { recursive: true })
        fs.writeFileSync(paths.zipPath, bytes)
        fs.writeFileSync(
          paths.metaPath,
          JSON.stringify(
            {
              schemaVersion: 1,
              key: choice.key,
              md5Asset: choice.md5Asset,
              mcVersion: '1.20.1',
              asset: choice.asset,
              md5: md5Hex(bytes),
              bytes: bytes.length,
              fetchedAt: now,
              lastCheckedAt: now,
              license: CFPA_LICENSE,
              licenseUrl: CFPA_LICENSE_URL,
              sourceUrl: CFPA_SOURCE_URL,
            },
            null,
            2,
          ),
          'utf8',
        )
        cfpa = await resolveCfpa({
          fs: fsPort,
          dataRoot,
          mcVersion: '1.20.1',
          loader: 'forge',
          now,
          allowNetwork: false,
        })
      } else {
        cfpa = await resolveCfpa({
          fs: fsPort,
          dataRoot,
          mcVersion: '1.20.1',
          loader: 'forge',
          now,
          fetchImpl: (input, init) => fetch(input, init),
          allowNetwork: true,
        })
      }
      expect(cfpa.note).toBeNull()
      expect(cfpa.meta).not.toBeNull()
      expect(cfpa.meta?.asset).toBe('Minecraft-Mod-Language-Modpack-1-20.zip')
      expect(cfpa.index).not.toBeNull()
      const cfpaNamespaces = cfpa.index?.namespaces ?? []
      expect(cfpaNamespaces.length).toBeGreaterThan(100)

      const summary: {
        cfpa: Record<string, unknown>
        dirs: Record<
          string,
          {
            jars: number
            builtin: number
            withEn: number
            totalKeys: number
            communityKeys: number
            communityFull: number
            communityPartial: number
            needsMachine: number
            noText: number
            failed: number
            matchedNamespaces: number
          }
        >
      } = {
        cfpa: {
          ...cfpa.meta,
          namespaces: cfpaNamespaces.length,
          source: localZip ? 'local-cached-zip' : 'network',
        },
        dirs: {},
      }

      for (const dir of REAL_DIRS) {
        if (!fs.existsSync(dir)) continue
        const gameDir = path.dirname(dir)
        const jars = listModJars(fsPort, gameDir)
        let builtin = 0
        let failed = 0
        let totalKeys = 0
        let communityKeys = 0
        let withEn = 0
        let communityFull = 0
        let communityPartial = 0
        let needsMachine = 0
        let noText = 0
        const matchedNamespaces = new Set<string>()
        for (const jar of jars) {
          if (!jar.enabled) continue
          const bundle = readModBundle(fsPort, jar.path, {
            fileName: jar.fileName,
            enabled: true,
          })
          if (bundle.error) {
            failed += 1
            continue
          }
          const namespaces = bundle.namespaces
          const enNamespaces = namespaces.filter((ns) => Object.keys(ns.en).length > 0)
          const modTotal = enNamespaces.reduce((sum, ns) => sum + Object.keys(ns.en).length, 0)
          totalKeys += modTotal
          if (modTotal > 0) withEn += 1
          const hasBuiltin = namespaces.some((ns) => Object.keys(ns.zh).length > 0)
          if (hasBuiltin) {
            builtin += 1
            continue
          }
          if (modTotal === 0) {
            noText += 1
            continue
          }
          let covered = 0
          for (const ns of enNamespaces) {
            const zh = cfpa.index?.getNamespace(ns.ns) ?? null
            if (!zh) continue
            let hit = 0
            for (const key of Object.keys(ns.en)) {
              if (typeof zh[key] === 'string' && zh[key].length > 0) hit += 1
            }
            if (hit > 0) {
              matchedNamespaces.add(ns.ns)
              covered += hit
            }
          }
          communityKeys += covered
          if (covered === modTotal) communityFull += 1
          else if (covered > 0) communityPartial += 1
          else needsMachine += 1
        }
        summary.dirs[path.basename(gameDir)] = {
          jars: jars.length,
          builtin,
          withEn,
          totalKeys,
          communityKeys,
          communityFull,
          communityPartial,
          needsMachine,
          noText,
          failed,
          matchedNamespaces: matchedNamespaces.size,
        }
      }
      fs.writeFileSync(
        path.join(process.cwd(), '_i18n-real-scan.json'),
        JSON.stringify(summary, null, 2),
        'utf8',
      )
      console.log(JSON.stringify(summary, null, 2))
      expect(Object.keys(summary.dirs).length).toBeGreaterThan(0)
    } finally {
      fs.rmSync(dataRoot, { recursive: true, force: true })
    }
  }, 240_000)
})
