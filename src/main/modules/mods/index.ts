import { openPathInShell } from '../../core/open-path'
import type { ModuleContext } from '../_registry'
import { getService, publishService } from '../_services'
import { resolveModuleRoots } from '../_context'
import { moduleIpc, type ModuleHandlers } from '../../kernel/ipc'
import { modsContract } from '@shared/mods'
import { makeHandlers } from './handlers'
import { createModsService } from './service'
import { createI18nService } from './i18n/service'
import { createSafeStorageI18nCipher } from './i18n/secure-storage'

export const moduleId = 'mods'

export function register(ctx: ModuleContext): void {
  const roots = resolveModuleRoots(ctx.dataRoot)
  const service = createModsService({
    roots,
    log: ctx.log,
    openPath: (target) => openPathInShell(target),
  })
  const i18n = createI18nService({
    roots,
    log: ctx.log,
    cipher: createSafeStorageI18nCipher(),
    fetchImpl: (input, init) => fetch(input, init),
    launchStatus: (instanceId) => {
      const launch = getService<{ status(id: string): { state: string } | null }>('launch')
      return launch?.status(instanceId) ?? null
    },
    cfpaBaseUrl: process.env.MCL_I18N_CFPA_BASE || undefined,
  })

  publishService(moduleId, service)
  publishService('mods.i18n', i18n)
  // Self-register so the frozen kernel can bind this contract at registerIpc().
  moduleIpc.handle(modsContract, makeHandlers(service, i18n) as unknown as ModuleHandlers)
  for (const event of ['changed', 'importProgress', 'importFinished'] as const) {
    service.onEvent(event, (payload) => {
      moduleIpc.emit(moduleId, event, payload)
    })
  }
  for (const event of ['i18nProgress', 'i18nFinished'] as const) {
    i18n.onEvent(event, (payload) => {
      moduleIpc.emit(moduleId, event, payload)
    })
  }

  ctx.log.info('module registered', { mcRoot: roots.mcRoot ? 'configured' : 'missing' })
}
