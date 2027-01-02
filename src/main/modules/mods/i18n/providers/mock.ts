import type { TranslationProvider } from './types'

/** In-memory provider for tests and local pipeline checks; no network. */
export function createMockProvider(
  translate: (text: string) => string | Promise<string>,
  options: { id?: 'deepl' | 'ollama'; model?: string } = {},
): TranslationProvider & { calls: string[][] } {
  const calls: string[][] = []
  return {
    id: options.id ?? 'deepl',
    model: options.model ?? 'mock',
    calls,
    async translateBatch(texts: string[]): Promise<string[]> {
      calls.push([...texts])
      const out: string[] = []
      for (const text of texts) out.push(await translate(text))
      return out
    },
  }
}
