import { describe, expect, it } from 'vitest'
import { createDeepLProvider, DEEPL_FREE_BASE, DEEPL_PRO_BASE } from '../providers/deepL'
import { createOllamaProvider, isLoopbackBaseUrl } from '../providers/ollama'
import { createMockProvider } from '../providers/mock'
import { I18nProviderError } from '../providers/types'

interface Captured {
  url: string
  init?: RequestInit
}

function jsonFetch(
  captured: Captured[],
  handler: (url: string, init?: RequestInit) => Response,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    captured.push({ url, init })
    return handler(url, init)
  }) as unknown as typeof fetch
}

function expectProviderError(error: unknown): I18nProviderError {
  expect(error).toBeInstanceOf(I18nProviderError)
  return error as I18nProviderError
}

describe('DeepL provider', () => {
  it('posts the text batch to the free/pro host with the key in a header', async () => {
    const captured: Captured[] = []
    const provider = createDeepLProvider({
      apiKey: 'secret-key:fx',
      fetchImpl: jsonFetch(captured, () =>
        new Response(JSON.stringify({ translations: [{ text: '你好' }, { text: '世界' }] }), {
          status: 200,
        }),
      ),
    })
    expect(provider.id).toBe('deepl')
    expect(provider.model).toBe('default')
    expect(await provider.translateBatch(['Hello', 'World'])).toEqual(['你好', '世界'])
    expect(captured).toHaveLength(1)
    const { url, init } = captured[0]
    expect(url).toBe(`${DEEPL_FREE_BASE}/v2/translate`)
    expect(init?.method).toBe('POST')
    const headers = init?.headers as Record<string, string>
    expect(headers.authorization).toBe('DeepL-Auth-Key secret-key:fx')
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    expect(body).toMatchObject({ text: ['Hello', 'World'], source_lang: 'EN', target_lang: 'ZH' })
    expect(body.model_type).toBeUndefined()
    expect(String(init?.body)).not.toContain('secret-key')

    const proCaptured: Captured[] = []
    const pro = createDeepLProvider({
      apiKey: 'pro-key',
      model: 'quality_optimized',
      fetchImpl: jsonFetch(proCaptured, () =>
        new Response(JSON.stringify({ translations: [{ text: '甲' }] }), { status: 200 }),
      ),
    })
    await pro.translateBatch(['One'])
    expect(proCaptured[0].url).toBe(`${DEEPL_PRO_BASE}/v2/translate`)
    expect(JSON.parse(String(proCaptured[0].init?.body)).model_type).toBe('quality_optimized')
    expect(pro.model).toBe('quality_optimized')
  })

  it('maps HTTP failures and network errors to provider error codes', async () => {
    const make = (status: number, body = '') =>
      createDeepLProvider({
        apiKey: 'k',
        fetchImpl: jsonFetch([], () => new Response(body, { status })),
      })

    const auth = await make(401).translateBatch(['x']).catch((error: unknown) => error)
    expect(expectProviderError(auth).code).toBe('MODS.I18N_AUTH_FAILED')
    expect(expectProviderError(auth).retryable).toBe(false)

    const rate = await make(429).translateBatch(['x']).catch((error: unknown) => error)
    expect(expectProviderError(rate).code).toBe('MODS.I18N_RATE_LIMITED')
    expect(expectProviderError(rate).retryable).toBe(true)

    const quota = await make(456).translateBatch(['x']).catch((error: unknown) => error)
    expect(expectProviderError(quota).code).toBe('MODS.I18N_RATE_LIMITED')

    const bad = await make(400, 'bad request').translateBatch(['x']).catch((error: unknown) => error)
    expect(expectProviderError(bad).code).toBe('MODS.I18N_CONFIG_INVALID')

    const down = await make(503).translateBatch(['x']).catch((error: unknown) => error)
    expect(expectProviderError(down).code).toBe('MODS.I18N_PROVIDER_UNAVAILABLE')
    expect(expectProviderError(down).retryable).toBe(true)

    const network = createDeepLProvider({
      apiKey: 'k',
      fetchImpl: (async () => {
        throw new TypeError('fetch failed')
      }) as unknown as typeof fetch,
    })
    const offline = await network.translateBatch(['x']).catch((error: unknown) => error)
    expect(expectProviderError(offline).code).toBe('MODS.I18N_PROVIDER_UNAVAILABLE')

    const mismatch = createDeepLProvider({
      apiKey: 'k',
      fetchImpl: jsonFetch([], () =>
        new Response(JSON.stringify({ translations: [{ text: 'only one' }] }), { status: 200 }),
      ),
    })
    const wrong = await mismatch.translateBatch(['a', 'b']).catch((error: unknown) => error)
    expect(expectProviderError(wrong).code).toBe('MODS.I18N_PROVIDER_UNAVAILABLE')

    expect(() => createDeepLProvider({ apiKey: '  ' })).toThrowError(I18nProviderError)
  })
})

describe('Ollama provider', () => {
  it('accepts only loopback base URLs', () => {
    expect(isLoopbackBaseUrl('http://127.0.0.1:11434')).toBe(true)
    expect(isLoopbackBaseUrl('http://localhost:11434/')).toBe(true)
    expect(isLoopbackBaseUrl('http://[::1]:11434')).toBe(true)
    expect(isLoopbackBaseUrl('http://192.168.1.2:11434')).toBe(false)
    expect(isLoopbackBaseUrl('https://ollama.example.com')).toBe(false)
    expect(isLoopbackBaseUrl('http://user@127.0.0.1:11434')).toBe(false)
    expect(() => createOllamaProvider({ baseUrl: 'http://10.0.0.2:11434' })).toThrowError(
      I18nProviderError,
    )
  })

  it('calls /api/chat per text and extracts message.content', async () => {
    const captured: Captured[] = []
    const provider = createOllamaProvider({
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3:4b',
      fetchImpl: jsonFetch(captured, (url, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> }
        const user = body.messages[1].content
        return new Response(
          JSON.stringify({ message: { role: 'assistant', content: `译:${user}` } }),
          { status: 200 },
        )
      }),
    })
    expect(await provider.translateBatch(['甲', '乙'])).toEqual(['译:甲', '译:乙'])
    expect(captured).toHaveLength(2)
    expect(captured[0].url).toBe('http://127.0.0.1:11434/api/chat')
    const body = JSON.parse(String(captured[0].init?.body)) as Record<string, unknown>
    expect(body).toMatchObject({ model: 'qwen3:4b', stream: false })
    expect(Array.isArray(body.messages)).toBe(true)
  })

  it('maps a missing model and unreachable server to clear errors', async () => {
    const missing = createOllamaProvider({
      fetchImpl: jsonFetch([], () =>
        new Response(JSON.stringify({ error: "model 'qwen3:4b' not found, try pulling it first" }), {
          status: 404,
        }),
      ),
    })
    const error = await missing.translateBatch(['x']).catch((cause: unknown) => cause)
    expect(expectProviderError(error).code).toBe('MODS.I18N_MODEL_MISSING')

    const unreachable = createOllamaProvider({
      fetchImpl: (async () => {
        throw new TypeError('connect ECONNREFUSED')
      }) as unknown as typeof fetch,
    })
    const down = await unreachable.translateBatch(['x']).catch((cause: unknown) => cause)
    const downError = expectProviderError(down)
    expect(downError.code).toBe('MODS.I18N_PROVIDER_UNAVAILABLE')
    expect(downError.message).toContain('127.0.0.1:11434')
  })
})

describe('mock provider', () => {
  it('records calls and returns translations', async () => {
    const mock = createMockProvider((text) => `[zh] ${text}`, { model: 'mock-model' })
    expect(await mock.translateBatch(['a', 'b'])).toEqual(['[zh] a', '[zh] b'])
    expect(mock.calls).toEqual([['a', 'b']])
    expect(mock.id).toBe('deepl')
    expect(mock.model).toBe('mock-model')
  })
})
