import { readFileSync } from 'node:fs'
import type { Provider } from '../../lib/llm/provider.ts'
import { SUBSCRIPTION_MODEL } from '../../lib/llm/subscription-provider.ts'

const reading = readFileSync(new URL('../fixtures/signal-model-2084/reading.json', import.meta.url), 'utf8')
// A subscription recorded this reading, so the double names the subscription's model: the runner prices a reading by its
// provider's model before sending it, and sends none it cannot price.
const provider: Provider = {
  research: async () => { throw new Error('unexpected research request') },
  configuredModel: () => SUBSCRIPTION_MODEL,
  complete: async () => reading,
  completeDetailed: async () => ({ text: reading, model: SUBSCRIPTION_MODEL, usage: { input_tokens: 100, output_tokens: 100 } }),
}

export const signalProviders = { anthropic: provider, openai: provider }
export const recordedSignalWords = ['Eröffnet einen neuen Standort', 'ne recrute plus de SDR']
