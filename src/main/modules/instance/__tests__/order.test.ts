import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ScopedLogger } from '../../../kernel/logger'
import { createInstanceService } from '../service'

const cleanup: string[] = []
afterEach(() => {
  for (const dir of cleanup.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const logger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined,
} as unknown as ScopedLogger

function addInstance(mcRoot: string, id: string): void {
  const dir = path.join(mcRoot, 'versions', id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      id,
      type: 'release',
      mainClass: 'net.minecraft.client.main.Main',
      libraries: [],
      arguments: { game: [], jvm: [] },
    }),
  )
}

describe('instance display order', () => {
  it('persists a manual order per Minecraft root and appends new instances', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcl-instance-order-'))
    cleanup.push(root)
    const mcRoot = path.join(root, 'mc')
    const dataRoot = path.join(root, 'data')
    for (const id of ['alpha', 'beta', 'gamma']) addInstance(mcRoot, id)

    const service = createInstanceService({ dataRoot, mcRoot }, logger)
    expect((await service.list()).map((item) => item.id)).toEqual(['alpha', 'beta', 'gamma'])

    const reordered = await service.reorder(['gamma', 'alpha'])
    expect(reordered.map((item) => item.id)).toEqual(['gamma', 'alpha', 'beta'])
    expect((await service.list()).map((item) => item.id)).toEqual(['gamma', 'alpha', 'beta'])

    // A fresh service instance reads the same persisted order.
    addInstance(mcRoot, 'delta')
    const restarted = createInstanceService({ dataRoot, mcRoot }, logger)
    expect((await restarted.list()).map((item) => item.id)).toEqual([
      'gamma',
      'alpha',
      'beta',
      'delta',
    ])

    // Duplicate/unknown ids are dropped; omitted current instances go last.
    const cleaned = await restarted.reorder(['beta', 'ghost', 'beta'])
    expect(cleaned.map((item) => item.id)).toEqual(['beta', 'alpha', 'delta', 'gamma'])

    // Order belongs to a Minecraft root: another root does not inherit it.
    const otherRoot = path.join(root, 'other-mc')
    for (const id of ['alpha', 'gamma']) addInstance(otherRoot, id)
    const other = createInstanceService({ dataRoot, mcRoot: otherRoot }, logger)
    expect((await other.list()).map((item) => item.id)).toEqual(['alpha', 'gamma'])
  })
})
