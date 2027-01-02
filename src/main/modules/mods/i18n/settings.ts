import path from 'node:path'
import type { I18nDeepLModel, I18nProvider, I18nSettings, I18nSettingsPatch } from '@shared/mods'
import type { FsPort } from '../../../core/ports'
import { nodeFsPort } from '../../../core/ports'
import { DEFAULT_OLLAMA_BASE_URL, DEFAULT_OLLAMA_MODEL, isLoopbackBaseUrl } from './providers/ollama'
import { I18nProviderError } from './providers/types'

/**
 * Automatic-localization settings persisted under
 * `dataRoot/modules/mods/i18n/settings.json`.
 *
 * The DeepL API key is never returned to the renderer and never written in
 * plaintext: it is encrypted through an injected cipher (Electron safeStorage
 * in production). When secure storage is unavailable the key stays in memory
 * for this session only.
 */

export interface I18nCipher {
  readonly available: boolean
  /** Diagnostic backend name only (`dpapi`, `gnome_libsecret`, ...). */
  readonly backend: string
  encrypt(plain: string): Buffer
  decrypt(encrypted: Buffer): string
}

interface StoredSettings {
  schemaVersion: 1
  autoCheck: boolean
  allowOnlineTranslate: boolean
  provider: I18nProvider
  deepLModel: I18nDeepLModel
  ollamaModel: string
  ollamaBaseUrl: string
  apiKeyEnc?: string | null
}

const DEEPLL_MODELS: I18nDeepLModel[] = [
  'default',
  'quality_optimized',
  'latency_optimized',
  'prefer_quality_optimized',
]

export function i18nSettingsFile(dataRoot: string): string {
  return path.join(dataRoot, 'modules', 'mods', 'i18n', 'settings.json')
}

export interface I18nSettingsStoreOptions {
  dataRoot: string
  fs?: FsPort
  /** Test seam; `null`/omitted forces "secure storage unavailable". */
  cipher?: I18nCipher | null
}

export class I18nSettingsStore {
  private readonly fs: FsPort
  private readonly file: string
  private readonly cipher: I18nCipher | null
  private autoCheck = true
  private allowOnlineTranslate = false
  private provider: I18nProvider = 'deepl'
  private deepLModel: I18nDeepLModel = 'default'
  private ollamaModel = DEFAULT_OLLAMA_MODEL
  private ollamaBaseUrl = DEFAULT_OLLAMA_BASE_URL
  private apiKey: string | null = null
  private apiKeyEnc: string | null = null
  readonly secureStorageAvailable: boolean
  decryptFailed = false

  constructor(options: I18nSettingsStoreOptions) {
    this.fs = options.fs ?? nodeFsPort()
    this.file = i18nSettingsFile(options.dataRoot)
    this.cipher = options.cipher ?? null
    this.secureStorageAvailable = Boolean(this.cipher?.available)
  }

  load(): void {
    if (!this.fs.exists(this.file)) return
    let parsed: Partial<StoredSettings>
    try {
      parsed = JSON.parse(this.fs.readText(this.file)) as Partial<StoredSettings>
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    if (typeof parsed.autoCheck === 'boolean') this.autoCheck = parsed.autoCheck
    if (typeof parsed.allowOnlineTranslate === 'boolean') {
      this.allowOnlineTranslate = parsed.allowOnlineTranslate
    }
    if (parsed.provider === 'deepl' || parsed.provider === 'ollama') this.provider = parsed.provider
    if (typeof parsed.deepLModel === 'string' && DEEPLL_MODELS.includes(parsed.deepLModel as I18nDeepLModel)) {
      this.deepLModel = parsed.deepLModel as I18nDeepLModel
    }
    if (typeof parsed.ollamaModel === 'string' && parsed.ollamaModel.trim()) {
      this.ollamaModel = parsed.ollamaModel.trim()
    }
    if (typeof parsed.ollamaBaseUrl === 'string' && isLoopbackBaseUrl(parsed.ollamaBaseUrl)) {
      this.ollamaBaseUrl = parsed.ollamaBaseUrl.trim()
    }
    if (typeof parsed.apiKeyEnc === 'string' && parsed.apiKeyEnc.length > 0) {
      this.apiKeyEnc = parsed.apiKeyEnc
      if (this.cipher?.available) {
        try {
          const plain = this.cipher.decrypt(Buffer.from(parsed.apiKeyEnc, 'base64'))
          if (plain.trim()) this.apiKey = plain.trim()
        } catch {
          this.decryptFailed = true
        }
      }
    }
  }

  view(): I18nSettings {
    return {
      autoCheck: this.autoCheck,
      allowOnlineTranslate: this.allowOnlineTranslate,
      provider: this.provider,
      deepLModel: this.deepLModel,
      ollamaModel: this.ollamaModel,
      ollamaBaseUrl: this.ollamaBaseUrl,
      deepLKeyConfigured: Boolean(this.apiKey),
      secureStorageAvailable: this.secureStorageAvailable,
    }
  }

  /** Main-process only; never crosses IPC. */
  apiKeyValue(): string | null {
    return this.apiKey
  }

  update(patch: I18nSettingsPatch): I18nSettings {
    if (patch.autoCheck !== undefined) this.autoCheck = patch.autoCheck
    if (patch.allowOnlineTranslate !== undefined) {
      this.allowOnlineTranslate = patch.allowOnlineTranslate
    }
    if (patch.provider !== undefined) {
      if (patch.provider !== 'deepl' && patch.provider !== 'ollama') {
        throw new I18nProviderError('MODS.I18N_CONFIG_INVALID', '未知的翻译服务商')
      }
      this.provider = patch.provider
    }
    if (patch.deepLModel !== undefined) {
      if (!DEEPLL_MODELS.includes(patch.deepLModel)) {
        throw new I18nProviderError('MODS.I18N_CONFIG_INVALID', '未知的 DeepL 模型选项')
      }
      this.deepLModel = patch.deepLModel
    }
    if (patch.ollamaModel !== undefined) {
      const model = patch.ollamaModel.trim()
      if (!model) throw new I18nProviderError('MODS.I18N_CONFIG_INVALID', 'Ollama 模型名不能为空')
      this.ollamaModel = model
    }
    if (patch.ollamaBaseUrl !== undefined) {
      const baseUrl = patch.ollamaBaseUrl.trim()
      if (!isLoopbackBaseUrl(baseUrl)) {
        throw new I18nProviderError(
          'MODS.I18N_CONFIG_INVALID',
          'Ollama 地址必须是本机回环地址（http://127.0.0.1:11434 或 http://localhost:11434）',
        )
      }
      this.ollamaBaseUrl = baseUrl
    }
    if (patch.deepLKey !== undefined) {
      const key = patch.deepLKey.trim()
      if (!key) {
        this.apiKey = null
        this.apiKeyEnc = null
      } else {
        this.apiKey = key
        if (this.cipher?.available) {
          try {
            this.apiKeyEnc = this.cipher.encrypt(key).toString('base64')
            this.decryptFailed = false
          } catch {
            // Encryption failure keeps the key in memory only.
            this.apiKeyEnc = null
          }
        } else {
          this.apiKeyEnc = null
        }
      }
    }
    this.persist()
    return this.view()
  }

  private persist(): void {
    const stored: StoredSettings = {
      schemaVersion: 1,
      autoCheck: this.autoCheck,
      allowOnlineTranslate: this.allowOnlineTranslate,
      provider: this.provider,
      deepLModel: this.deepLModel,
      ollamaModel: this.ollamaModel,
      ollamaBaseUrl: this.ollamaBaseUrl,
      apiKeyEnc: this.apiKeyEnc,
    }
    this.fs.writeTextAtomic(this.file, `${JSON.stringify(stored, null, 2)}\n`)
  }
}
