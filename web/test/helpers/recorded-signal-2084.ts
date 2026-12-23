import { readFileSync } from 'node:fs'
import type { Provider } from '../../lib/llm/provider.ts'

const reading = readFileSync(new URL('../fixtures/signal-model-2084/reading.json', import.meta.url), 'utf8')
const provider: Provider = {
  configuredModel: () => 'claude-haiku-4-5',
  research: async () => { throw new Error('unexpected research request') },
  complete: async () => reading,
}

export const signalProviders = { anthropic: provider, openai: provider }
export const recordedSignalWords = ['Eröffnet einen neuen Standort', 'ne recrute plus de SDR']
