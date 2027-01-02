import type { ModsModuleService } from './service'
import type {
  I18nSettingsPatch,
  ModsI18nService,
} from '@shared/mods'

/** Contract methods → service. Kernel validates inputs/outputs and wraps Result. */
export function makeHandlers(service: ModsModuleService, i18n?: ModsI18nService) {
  return {
    scan: (input: { instanceId: string; kind?: 'mods' | 'resourcepacks' | 'shaderpacks' }) =>
      service.scan(input),
    setEnabled: (input: {
      instanceId: string
      kind: 'mods' | 'resourcepacks' | 'shaderpacks'
      names: string[]
      enabled: boolean
    }) => service.setEnabled(input),
    remove: (input: {
      instanceId: string
      kind: 'mods' | 'resourcepacks' | 'shaderpacks'
      names: string[]
    }) => service.remove(input),
    installLocalFile: (input: {
      instanceId: string
      path: string
      kind?: 'mods' | 'resourcepacks' | 'shaderpacks'
    }) => service.installLocalFile(input),
    analyzeDependencies: (input: { instanceId: string }) => service.analyzeDependencies(input),
    importModpack: (input: { filePath: string; name?: string }) => service.importModpack(input),
    cancelImport: (input: { jobId: string }) => service.cancelImport(input.jobId),
    pauseImport: (input: { jobId: string }) => service.pauseImport(input.jobId),
    resumeImport: (input: { jobId: string }) => service.resumeImport(input.jobId),
    importStatus: (input: { jobId: string }) => service.importStatus(input.jobId),
    importResult: (input: { jobId: string }) => service.importResult(input.jobId),
    exportModpack: (input: { instanceId: string; outPath?: string }) =>
      service.exportModpack(input),
    openFolder: (input: {
      instanceId: string
      kind: 'mods' | 'resourcepacks' | 'shaderpacks'
    }) => service.openFolder(input),
    i18nSettings: () => i18n?.i18nSettings(),
    i18nUpdateSettings: (input: I18nSettingsPatch) => i18n?.i18nUpdateSettings(input),
    i18nStatus: (input: { instanceId: string }) => i18n?.i18nStatus(input),
    i18nCheck: (input: { instanceId: string }) => i18n?.i18nCheck(input),
    i18nStart: (input: { instanceId: string }) => i18n?.i18nStart(input),
    i18nCancel: (input: { jobId: string }) => i18n?.i18nCancel(input),
    i18nClearCache: () => i18n?.i18nClearCache(),
    i18nRemovePack: (input: { instanceId: string }) => i18n?.i18nRemovePack(input),
  }
}

export type ModsHandlers = ReturnType<typeof makeHandlers>
