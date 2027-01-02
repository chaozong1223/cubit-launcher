import { I18nProviderError, joinUrl, messageOf, type TranslationProvider } from './types'

/**
 * Local Ollama provider (default http://127.0.0.1:11434). Requests never leave
 * the machine: only loopback base URLs are accepted. One chat call is made per
 * text so a bad item cannot corrupt a whole batch.
 */

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434'
export const DEFAULT_OLLAMA_MODEL = 'qwen3:4b'

const SYSTEM_PROMPT =
  'You translate Minecraft mod localization strings from English into Simplified Chinese. ' +
  'Keep every placeholder token such as sentinel markers, %s, %1$s, %d, {0}, {name}, color codes and \\n exactly as given. ' +
  'Reply with the translation only: no quotes, no notes, no explanations.'

export function isLoopbackBaseUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
    if (url.username || url.password || url.search || url.hash) return false
    const host = url.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

export interface OllamaProviderOptions {
  baseUrl?: string
  model?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

function mapStatus(status: number, body: string): I18nProviderError {
  const snippet = body.trim().slice(0, 200)
  if (status === 404 || /model .*not found|try pulling/i.test(body)) {
    return new I18nProviderError(
      'MODS.I18N_MODEL_MISSING',
      `Ollama 模型不存在，请先执行 ollama pull（${snippet || 'not found'}）`,
      { status },
    )
  }
  return new I18nProviderError(
    'MODS.I18N_PROVIDER_UNAVAILABLE',
    `Ollama 调用失败（HTTP ${status}）${snippet ? `：${snippet}` : ''}`,
    { status, retryable: status >= 500 },
  )
}

export function createOllamaProvider(options: OllamaProviderOptions = {}): TranslationProvider {
  const baseUrl = (options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL).trim()
  if (!isLoopbackBaseUrl(baseUrl)) {
    throw new I18nProviderError(
      'MODS.I18N_CONFIG_INVALID',
      'Ollama 地址必须是本机回环地址（http://127.0.0.1:11434 或 localhost）',
    )
  }
  const model = (options.model ?? DEFAULT_OLLAMA_MODEL).trim()
  if (!model) {
    throw new I18nProviderError('MODS.I18N_CONFIG_INVALID', '请填写 Ollama 模型名（例如 qwen3:4b）')
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? 120_000
  const endpoint = joinUrl(baseUrl, '/api/chat')

  const translateOne = async (text: string): Promise<string> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          options: { temperature: 0 },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: text },
          ],
        }),
        signal: controller.signal,
      })
    } catch (error) {
      const aborted = error instanceof Error && error.name === 'AbortError'
      throw new I18nProviderError(
        'MODS.I18N_PROVIDER_UNAVAILABLE',
        aborted
          ? 'Ollama 请求超时'
          : `无法连接 Ollama（${baseUrl}）：${messageOf(error)}`,
        { retryable: true },
      )
    } finally {
      clearTimeout(timer)
    }
    const body = await response.text()
    if (!response.ok) throw mapStatus(response.status, body)
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      throw new I18nProviderError('MODS.I18N_PROVIDER_UNAVAILABLE', 'Ollama 返回了无法解析的响应')
    }
    const content = (parsed as { message?: { content?: unknown } })?.message?.content
    if (typeof content !== 'string') {
      throw new I18nProviderError('MODS.I18N_PROVIDER_UNAVAILABLE', 'Ollama 响应缺少 message.content')
    }
    return content
  }

  return {
    id: 'ollama',
    model,
    async translateBatch(texts: string[]): Promise<string[]> {
      const out: string[] = []
      for (const text of texts) {
        out.push(await translateOne(text))
      }
      return out
    },
  }
}
