import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ScopedLogger } from '../../../kernel/logger'
import { ZipArchive } from '../../../core/zip/reader'
import { isPackArchive } from '../../mods/modpack'
import { ServerService } from '../service'

const silentLog = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as unknown as ScopedLogger

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('ServerService info', () => {
  it('exposes the stored loader and loaderVersion in listed and status info', () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-server-info-'))
    roots.push(dataRoot)
    const dir = path.join(dataRoot, 'servers', 'srv-1')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(
      path.join(dir, 'server.json'),
      JSON.stringify({
        id: 'srv-1',
        name: 'Forge 服',
        versionId: '1.20.1-forge-47.4.23',
        mcVersion: '1.20.1',
        loader: 'forge',
        loaderVersion: '47.4.23',
        port: 25565,
        memoryMb: 2048,
        onlineMode: true,
        createdAt: 1,
      }),
      'utf8',
    )
    const service = new ServerService({
      dataRoot,
      mcRoot: null,
      log: silentLog,
      resolveJava: async () => ({ path: 'java.exe', version: '17' }),
    })
    const listed = service.list()
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({
      id: 'srv-1',
      mcVersion: '1.20.1',
      loader: 'forge',
      loaderVersion: '47.4.23',
    })
    expect(service.status('srv-1')).toMatchObject({
      loader: 'forge',
      loaderVersion: '47.4.23',
    })
  })

  it('exports a launcher-importable mrpack without ./ entry prefixes', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-server-pack-'))
    roots.push(dataRoot)
    const dir = path.join(dataRoot, 'servers', 'srv-2')
    fs.mkdirSync(path.join(dir, 'mods'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'mods', 'example-1.0.jar'), 'jar-bytes')
    fs.writeFileSync(path.join(dir, 'config', 'a.toml'), 'x = 1')
    fs.writeFileSync(
      path.join(dir, 'server.json'),
      JSON.stringify({
        id: 'srv-2',
        name: 'Forge 服',
        versionId: '1.20.1-forge-47.4.23',
        mcVersion: '1.20.1',
        loader: 'forge',
        loaderVersion: '47.4.23',
        port: 25565,
        memoryMb: 2048,
        onlineMode: true,
        createdAt: 1,
      }),
      'utf8',
    )
    const service = new ServerService({
      dataRoot,
      mcRoot: null,
      log: silentLog,
      resolveJava: async () => ({ path: 'java.exe', version: '17' }),
    })
    const result = await service.exportClientPack('srv-2')
    expect(result.path.endsWith('.mrpack')).toBe(true)
    const archive = ZipArchive.open(fs.readFileSync(result.path))
    expect(archive.entries.some((entry) => entry.name.startsWith('./'))).toBe(false)
    expect(archive.has('modrinth.index.json')).toBe(true)
    expect(archive.entries.some((entry) => entry.name === 'overrides/mods/example-1.0.jar')).toBe(true)
    expect(isPackArchive(archive)).toBe(true)
    const index = JSON.parse(archive.read('modrinth.index.json').toString('utf8')) as {
      dependencies: Record<string, string>
    }
    expect(index.dependencies).toMatchObject({ minecraft: '1.20.1', forge: '47.4.23' })
  })
})
