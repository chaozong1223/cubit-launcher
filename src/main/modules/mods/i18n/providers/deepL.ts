import { I18nProviderError, joinUrl, messageOf, type TranslationProvider } from './types'

/**
 * DeepL API provider. The user supplies their own API key (stored encrypted in
 * the main process); free keys ending in `:fx` use the free API host.
 * Docs: https://developers.deepl.com/api-reference/translate
 */

export const DEEPL_FREE_BASE = 'https://api-free.deepl.com'
export const DEEPL_PRO_BASE = 'https://api.deepl.com'

export interface DeepLProviderOptions {
  apiKey: string
  model?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  baseUrl?: string
}

function statusToError(status: number, body: string): I18nProviderError {
  const snippet = body.trim().slice(0, 200)
  if (status === 401 || status === 403) {
    return new I18nProviderError('MODS.I18N_AUTH_FAILED', 'DeepL API Key 无效或没有权限', { status })
  }
  if (status === 429 || status === 456) {
    return new I18nProviderError(
      'MODS.I18N_RATE_LIMITED',
      status === 456 ? 'DeepL 本月翻译额度已用完' : 'DeepL 请求过于频繁，请稍后重试',
      { status, retryable: true },
    )
  }
  if (status === 400 || status === 404 || status === 413) {
    return new I18nProviderError(
      'MODS.I18N_CONFIG_INVALID',
      `DeepL 请求被拒绝（HTTP ${status}）${snippet ? `：${snippet}` : ''}`,
      { status },
    )
  }
  return new I18nProviderError(
    'MODS.I18N_PROVIDER_UNAVAILABLE',
    `DeepL 服务暂时不可用（HTTP ${status}）${snippet ? `：${snippet}` : ''}`,
    { status, retryable: status >= 500 },
  )
}

export function createDeepLProvider(options: DeepLProviderOptions): TranslationProvider {
  const apiKey = options.apiKey.trim()
  if (!apiKey) {
    throw new I18nProviderError('MODS.I18N_CONFIG_INVALID', '尚未配置 DeepL API Key')
  }
  const model = options.model && options.model !== 'default' ? options.model : ''
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 45_000
  const baseUrl =
    options.baseUrl ?? (apiKey.endsWith(':fx') ? DEEPL_FREE_BASE : DEEPL_PRO_BASE)
  const endpoint = joinUrl(baseUrl, '/v2/translate')

  return {
    id: 'deepl',
    model: model || 'default',
    async translateBatch(texts: string[]): Promise<string[]> {
      if (texts.length === 0) return []
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      let response: Response
      try {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            authorization: `DeepL-Auth-Key ${apiKey}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            text: texts,
            source_lang: 'EN',
            target_lang: 'ZH',
            ...(model ? { model_type: model } : {}),
          }),
          signal: controller.signal,
        })
      } catch (error) {
        const aborted = error instanceof Error && error.name === 'AbortError'
        throw new I18nProviderError(
          'MODS.I18N_PROVIDER_UNAVAILABLE',
          aborted ? 'DeepL 请求超时' : `无法连接 DeepL：${messageOf(error)}`,
          { retryable: true },
        )
      } finally {
        clearTimeout(timer)
      }
      const body = await response.text()
      if (!response.ok) throw statusToError(response.status, body)
      let parsed: unknown
      try {
        parsed = JSON.parse(body)
      } catch {
        throw new I18nProviderError('MODS.I18N_PROVIDER_UNAVAILABLE', 'DeepL 返回了无法解析的响应')
      }
      const translations = (parsed as { translations?: unknown }).translations
      if (!Array.isArray(translations) || translations.length !== texts.length) {
        throw new I18nProviderError(
          'MODS.I18N_PROVIDER_UNAVAILABLE',
          'DeepL 返回的译文条数与请求不一致',
        )
      }
      return translations.map((item) => {
        const text = (item as { text?: unknown })?.text
        if (typeof text !== 'string') {
          throw new I18nProviderError('MODS.I18N_PROVIDER_UNAVAILABLE', 'DeepL 返回了无效的译文条目')
        }
        return text
      })
    },
  }
}
