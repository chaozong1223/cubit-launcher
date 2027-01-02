import { AppError } from '@shared/errors'

/** Machine-translation provider interface (DeepL, Ollama, test mocks). */

export type I18nProviderErrorCode =
  | 'MODS.I18N_AUTH_FAILED'
  | 'MODS.I18N_RATE_LIMITED'
  | 'MODS.I18N_PROVIDER_UNAVAILABLE'
  | 'MODS.I18N_MODEL_MISSING'
  | 'MODS.I18N_CONFIG_INVALID'

export class I18nProviderError extends AppError {
  readonly status?: number

  constructor(
    code: I18nProviderErrorCode,
    message: string,
    options: { retryable?: boolean; status?: number; details?: Record<string, unknown> } = {},
  ) {
    super(code, message, { retryable: options.retryable, details: options.details })
    this.name = 'I18nProviderError'
    this.status = options.status
  }
}

export interface TranslationProvider {
  readonly id: 'deepl' | 'ollama'
  readonly model: string
  /** Translate a batch of protected source texts; returns one string per input. */
  translateBatch(texts: string[]): Promise<string[]>
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function joinUrl(baseUrl: string, pathname: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${pathname}`
}
