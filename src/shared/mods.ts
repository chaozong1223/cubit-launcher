import { z } from 'zod'
import { defineContract } from './kernel'
import { LoaderSchema } from './instance'
import { JobFinishedSchema, JobProgressSchema } from './job'

/** Resource directories managed by the mods module. */
export const ModKind = z.enum(['mods', 'resourcepacks', 'shaderpacks', 'datapacks'])
export type ModKind = z.infer<typeof ModKind>

export const ModDependencySchema = z.object({
  /** Namespaced id, e.g. `fabric-api`, `minecraft`, `forge`. */
  id: z.string().min(1).max(128),
  /** Declared version range; null/empty means any version. */
  versionRange: z.string().max(256).nullable(),
  mandatory: z.boolean(),
  source: z.enum(['fabric', 'forge', 'neoforge']),
})
export type ModDependency = z.infer<typeof ModDependencySchema>

export const ModMetadataSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().max(256).nullable(),
  version: z.string().max(128).nullable(),
  loader: z.enum(['fabric', 'forge', 'neoforge', 'quilt', 'unknown']),
  dependencies: z.array(ModDependencySchema),
})
export type ModMetadata = z.infer<typeof ModMetadataSchema>

export const ModFileSchema = z.object({
  /** User-facing name without the `.disabled` suffix. */
  name: z.string().min(1),
  /** Actual file name on disk, including `.disabled` when disabled. */
  fileName: z.string().min(1),
  kind: ModKind,
  enabled: z.boolean(),
  size: z.number().int().nonnegative(),
  modifiedAt: z.number().int().nonnegative(),
  metadata: ModMetadataSchema.nullable(),
  metadataError: z.string().nullable(),
})
export type ModFile = z.infer<typeof ModFileSchema>

export const DependencyIssueSchema = z.object({
  kind: z.enum(['missing', 'version-mismatch', 'mc-mismatch', 'loader-mismatch']),
  /** Installed mod that declared the dependency (display name). */
  mod: z.string(),
  modId: z.string(),
  dependency: z.string(),
  requiredRange: z.string().nullable(),
  installedVersion: z.string().nullable(),
  message: z.string(),
})
export type DependencyIssue = z.infer<typeof DependencyIssueSchema>

export const KindFilesSchema = z.object({
  enabled: z.array(ModFileSchema),
  disabled: z.array(ModFileSchema),
})
export type KindFiles = z.infer<typeof KindFilesSchema>

export const ModScanResultSchema = z.object({
  instanceId: z.string(),
  gameDir: z.string(),
  files: z.object({
    mods: KindFilesSchema,
    resourcepacks: KindFilesSchema,
    shaderpacks: KindFilesSchema,
    datapacks: KindFilesSchema,
  }),
  totals: z.object({
    enabled: z.number().int().nonnegative(),
    disabled: z.number().int().nonnegative(),
  }),
  issues: z.array(DependencyIssueSchema),
})
export type ModScanResult = z.infer<typeof ModScanResultSchema>

export const BatchOperationResultSchema = z.object({
  changed: z.array(z.string()),
  skipped: z.array(z.string()),
  errors: z.array(z.object({ name: z.string(), message: z.string() })),
})
export type BatchOperationResult = z.infer<typeof BatchOperationResultSchema>

export const InstallLocalFileResultSchema = z.object({
  kind: ModKind,
  targetPath: z.string(),
  file: ModFileSchema,
})
export type InstallLocalFileResult = z.infer<typeof InstallLocalFileResultSchema>

export const ModpackFormat = z.enum(['modrinth', 'curseforge'])
export type ModpackFormat = z.infer<typeof ModpackFormat>

export const ModpackImportResultSchema = z.object({
  instanceId: z.string(),
  dirName: z.string(),
  name: z.string(),
  format: ModpackFormat,
  mcVersion: z.string().nullable(),
  loader: z.object({
    type: z.enum(['vanilla', 'fabric', 'quilt', 'forge', 'neoforge', 'unknown']),
    version: z.string().nullable(),
  }),
  downloaded: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  overrides: z.number().int().nonnegative(),
  needsBaseInstall: z.boolean(),
  warnings: z.array(z.string()),
})
export type ModpackImportResult = z.infer<typeof ModpackImportResultSchema>

/**
 * `importModpack` is a background job: the RPC returns as soon as the pack has
 * been validated and the target directory name is reserved. Progress and the
 * final result are delivered as `importProgress` / `importFinished` events.
 */
export const ModpackImportStartSchema = z.object({
  jobId: z.string().min(1),
  /** Planned instance id (= target directory name). */
  instanceId: z.string().min(1),
  dirName: z.string().min(1),
  name: z.string().min(1),
  format: ModpackFormat,
  mcVersion: z.string().nullable(),
  loader: LoaderSchema,
  /** Downloadable files + override entries that will be processed. */
  totalFiles: z.number().int().nonnegative(),
  needsBaseInstall: z.boolean(),
})
export type ModpackImportStart = z.infer<typeof ModpackImportStartSchema>

export const ModpackImportProgressSchema = JobProgressSchema.extend({
  instanceId: z.string().min(1),
  format: ModpackFormat,
})
export type ModpackImportProgress = z.infer<typeof ModpackImportProgressSchema>

export const ModpackImportFinishedSchema = JobFinishedSchema.extend({
  instanceId: z.string().min(1),
  result: ModpackImportResultSchema.nullable(),
})
export type ModpackImportFinished = z.infer<typeof ModpackImportFinishedSchema>

export const ModpackExportResultSchema = z.object({
  path: z.string(),
  format: z.literal('mrpack'),
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
})
export type ModpackExportResult = z.infer<typeof ModpackExportResultSchema>

// ---------- automatic localization (i18n) ----------

export const I18nProviderSchema = z.enum(['deepl', 'ollama'])
export type I18nProvider = z.infer<typeof I18nProviderSchema>

export const I18nDeepLModelSchema = z.enum([
  'default',
  'quality_optimized',
  'latency_optimized',
  'prefer_quality_optimized',
])
export type I18nDeepLModel = z.infer<typeof I18nDeepLModelSchema>

export const I18nSettingsSchema = z.object({
  /** Only check for CFPA updates / missing translations; never triggers a job. */
  autoCheck: z.boolean(),
  /** Master switch for machine translation (default off, D6/D8). */
  allowOnlineTranslate: z.boolean(),
  provider: I18nProviderSchema,
  deepLModel: I18nDeepLModelSchema,
  ollamaModel: z.string().max(128),
  ollamaBaseUrl: z.string().max(256),
  /** Whether a DeepL API key is held in the main process (never returned). */
  deepLKeyConfigured: z.boolean(),
  secureStorageAvailable: z.boolean(),
})
export type I18nSettings = z.infer<typeof I18nSettingsSchema>

export const I18nSettingsPatchSchema = z.object({
  autoCheck: z.boolean().optional(),
  allowOnlineTranslate: z.boolean().optional(),
  provider: I18nProviderSchema.optional(),
  deepLModel: I18nDeepLModelSchema.optional(),
  ollamaModel: z.string().min(1).max(128).optional(),
  ollamaBaseUrl: z.string().min(8).max(256).optional(),
  /** Write-only DeepL API key; an empty string clears the stored key. */
  deepLKey: z.string().max(256).optional(),
})
export type I18nSettingsPatch = z.infer<typeof I18nSettingsPatchSchema>

export const I18nModStatusSchema = z.enum([
  'builtin',
  'community',
  'community-machine',
  'machine',
  'partial',
  'missing',
  'failed',
  'disabled',
])
export type I18nModStatus = z.infer<typeof I18nModStatusSchema>

export const I18nModReportSchema = z.object({
  file: z.string().min(1),
  modId: z.string().nullable(),
  modName: z.string().nullable(),
  status: I18nModStatusSchema,
  namespaces: z.array(z.string()),
  totalKeys: z.number().int().nonnegative(),
  communityKeys: z.number().int().nonnegative(),
  machineKeys: z.number().int().nonnegative(),
  failedKeys: z.number().int().nonnegative(),
  /** `namespace:key` entries translated by the machine provider. */
  machineTranslatedKeys: z.array(z.string()),
  reason: z.string().nullable(),
})
export type I18nModReport = z.infer<typeof I18nModReportSchema>

export const I18nCfpaInfoSchema = z.object({
  mcVersion: z.string(),
  asset: z.string(),
  md5: z.string(),
  bytes: z.number().int().nonnegative(),
  fetchedAt: z.number().int().nonnegative(),
  license: z.string(),
  licenseUrl: z.string(),
  sourceUrl: z.string(),
})
export type I18nCfpaInfo = z.infer<typeof I18nCfpaInfoSchema>

export const I18nReportSchema = z.object({
  instanceId: z.string(),
  generatedAt: z.number().int().nonnegative(),
  gameDir: z.string(),
  packPath: z.string().nullable(),
  packFormat: z.number().int().nullable(),
  enabled: z.boolean(),
  language: z.string().nullable(),
  cfpa: I18nCfpaInfoSchema.nullable(),
  counts: z.object({
    mods: z.number().int().nonnegative(),
    builtin: z.number().int().nonnegative(),
    community: z.number().int().nonnegative(),
    communityMachine: z.number().int().nonnegative(),
    machine: z.number().int().nonnegative(),
    partial: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    disabled: z.number().int().nonnegative(),
    communityKeys: z.number().int().nonnegative(),
    machineKeys: z.number().int().nonnegative(),
    failedKeys: z.number().int().nonnegative(),
  }),
  mods: z.array(I18nModReportSchema),
  machineFailures: z.array(
    z.object({ mod: z.string(), key: z.string(), reason: z.string() }),
  ),
  warnings: z.array(z.string()),
  license: z.string().nullable(),
  licenseUrl: z.string().nullable(),
  sourceUrl: z.string().nullable(),
})
export type I18nReport = z.infer<typeof I18nReportSchema>

export const I18nCheckResultSchema = z.object({
  instanceId: z.string(),
  gameDir: z.string(),
  checkedAt: z.number().int().nonnegative(),
  cfpa: z
    .object({
      mcVersion: z.string(),
      asset: z.string(),
      md5: z.string(),
      fetchedAt: z.number().int().nonnegative(),
      updateAvailable: z.boolean(),
    })
    .nullable(),
  cfpaNote: z.string().nullable(),
  mods: z.array(
    z.object({
      file: z.string().min(1),
      modId: z.string().nullable(),
      modName: z.string().nullable(),
      status: z.enum(['builtin', 'community', 'needs-machine', 'missing', 'failed', 'disabled']),
      namespaces: z.array(z.string()),
      totalKeys: z.number().int().nonnegative(),
      communityKeys: z.number().int().nonnegative(),
      reason: z.string().nullable(),
    }),
  ),
  counts: z.object({
    total: z.number().int().nonnegative(),
    builtin: z.number().int().nonnegative(),
    community: z.number().int().nonnegative(),
    needsMachine: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    disabled: z.number().int().nonnegative(),
  }),
})
export type I18nCheckResult = z.infer<typeof I18nCheckResultSchema>

export const I18nPackStateSchema = z.object({
  path: z.string(),
  exists: z.boolean(),
  enabled: z.boolean(),
  language: z.string().nullable(),
  registered: z.boolean(),
})
export type I18nPackState = z.infer<typeof I18nPackStateSchema>

export const I18nStatusSchema = z.object({
  settings: I18nSettingsSchema,
  cacheEntries: z.number().int().nonnegative(),
  report: I18nReportSchema.nullable(),
  pack: I18nPackStateSchema.nullable(),
  instanceRunning: z.boolean(),
  activeJob: JobProgressSchema.nullable(),
})
export type I18nStatus = z.infer<typeof I18nStatusSchema>

export const I18nProgressSchema = JobProgressSchema.extend({
  instanceId: z.string(),
})
export type I18nProgress = z.infer<typeof I18nProgressSchema>

export const I18nFinishedSchema = JobFinishedSchema.extend({
  instanceId: z.string(),
  report: I18nReportSchema.nullable(),
})
export type I18nFinished = z.infer<typeof I18nFinishedSchema>

export const contract = defineContract({
  id: 'mods',
  methods: {
    scan: {
      input: z.object({
        instanceId: z.string().min(1),
        kind: ModKind.optional(),
      }),
      output: ModScanResultSchema,
    },
    setEnabled: {
      input: z.object({
        instanceId: z.string().min(1),
        kind: ModKind,
        names: z.array(z.string().min(1)).min(1),
        enabled: z.boolean(),
      }),
      output: BatchOperationResultSchema,
    },
    remove: {
      input: z.object({
        instanceId: z.string().min(1),
        kind: ModKind,
        names: z.array(z.string().min(1)).min(1),
      }),
      output: BatchOperationResultSchema,
    },
    installLocalFile: {
      input: z.object({
        instanceId: z.string().min(1),
        path: z.string().min(1),
        kind: ModKind.optional(),
      }),
      output: InstallLocalFileResultSchema,
    },
    analyzeDependencies: {
      input: z.object({ instanceId: z.string().min(1) }),
      output: z.object({ issues: z.array(DependencyIssueSchema) }),
    },
    importModpack: {
      input: z.object({
        filePath: z.string().min(1),
        name: z.string().min(1).max(64).optional(),
      }),
      output: ModpackImportStartSchema,
    },
    cancelImport: {
      input: z.object({ jobId: z.string().min(1) }),
      output: z.object({ cancelled: z.boolean() }),
    },
    pauseImport: {
      input: z.object({ jobId: z.string().min(1) }),
      output: z.object({ paused: z.boolean() }),
    },
    resumeImport: {
      input: z.object({ jobId: z.string().min(1) }),
      output: z.object({ resumed: z.boolean() }),
    },
    importStatus: {
      input: z.object({ jobId: z.string().min(1) }),
      output: ModpackImportProgressSchema.nullable(),
    },
    importResult: {
      input: z.object({ jobId: z.string().min(1) }),
      output: ModpackImportFinishedSchema.nullable(),
    },
    exportModpack: {
      input: z.object({
        instanceId: z.string().min(1),
        outPath: z.string().min(1).optional(),
      }),
      output: ModpackExportResultSchema,
    },
    openFolder: {
      input: z.object({
        instanceId: z.string().min(1),
        kind: ModKind,
      }),
      output: z.object({ path: z.string() }),
    },
    i18nSettings: {
      input: z.void(),
      output: I18nSettingsSchema,
    },
    i18nUpdateSettings: {
      input: I18nSettingsPatchSchema,
      output: I18nSettingsSchema,
    },
    i18nStatus: {
      input: z.object({ instanceId: z.string().min(1) }),
      output: I18nStatusSchema,
    },
    i18nCheck: {
      input: z.object({ instanceId: z.string().min(1) }),
      output: I18nCheckResultSchema,
    },
    i18nStart: {
      input: z.object({ instanceId: z.string().min(1) }),
      output: z.object({ jobId: z.string().min(1), instanceId: z.string().min(1) }),
    },
    i18nCancel: {
      input: z.object({ jobId: z.string().min(1) }),
      output: z.object({ cancelled: z.boolean() }),
    },
    i18nClearCache: {
      input: z.void(),
      output: z.object({ cleared: z.number().int().nonnegative() }),
    },
    i18nRemovePack: {
      input: z.object({ instanceId: z.string().min(1) }),
      output: z.object({
        ok: z.boolean(),
        restoredLanguage: z.string().nullable(),
        changed: z.boolean(),
      }),
    },
  },
  events: {
    changed: { payload: z.object({ instanceId: z.string() }) },
    importProgress: {
      payload: ModpackImportProgressSchema,
      throttleMs: 100,
    },
    importFinished: {
      payload: ModpackImportFinishedSchema,
    },
    i18nProgress: {
      payload: I18nProgressSchema,
      throttleMs: 100,
    },
    i18nFinished: {
      payload: I18nFinishedSchema,
    },
  },
})

export const modsContract = contract
export type ModsContract = typeof contract

export interface ModsService {
  scan(input: { instanceId: string; kind?: ModKind }): Promise<ModScanResult>
  setEnabled(input: {
    instanceId: string
    kind: ModKind
    names: string[]
    enabled: boolean
  }): Promise<BatchOperationResult>
  remove(input: { instanceId: string; kind: ModKind; names: string[] }): Promise<BatchOperationResult>
  installLocalFile(input: {
    instanceId: string
    path: string
    kind?: ModKind
  }): Promise<InstallLocalFileResult>
  analyzeDependencies(input: { instanceId: string }): Promise<{ issues: DependencyIssue[] }>
  importModpack(input: { filePath: string; name?: string }): Promise<ModpackImportStart>
  cancelImport(jobId: string): Promise<{ cancelled: boolean }>
  pauseImport(jobId: string): Promise<{ paused: boolean }>
  resumeImport(jobId: string): Promise<{ resumed: boolean }>
  importStatus(jobId: string): Promise<ModpackImportProgress | null>
  importResult(jobId: string): Promise<ModpackImportFinished | null>
  exportModpack(input: { instanceId: string; outPath?: string }): Promise<ModpackExportResult>
  openFolder(input: { instanceId: string; kind: ModKind }): Promise<{ path: string }>
}

/** Automatic localization surface provided alongside ModsModuleService. */
export interface ModsI18nService {
  i18nSettings(): I18nSettings
  i18nUpdateSettings(input: I18nSettingsPatch): Promise<I18nSettings>
  i18nStatus(input: { instanceId: string }): Promise<I18nStatus>
  i18nCheck(input: { instanceId: string }): Promise<I18nCheckResult>
  i18nStart(input: { instanceId: string }): Promise<{ jobId: string; instanceId: string }>
  i18nCancel(input: { jobId: string }): { cancelled: boolean }
  i18nClearCache(): Promise<{ cleared: number }>
  i18nRemovePack(input: {
    instanceId: string
  }): Promise<{ ok: boolean; restoredLanguage: string | null; changed: boolean }>
  onEvent(event: string, listener: (payload: unknown) => void): () => void
}
