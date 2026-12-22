import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DISCOVERY_SONNET_MODEL, DISCOVERY_SONNET_PRICE } from '../lib/discover/pricing.ts'
import { completionCost } from '../lib/llm/spend-pricing.ts'

const recorded = JSON.parse(readFileSync(new URL('./fixtures/qualification-semantic/nettle-real-response.json', import.meta.url), 'utf8'))

test('DAZL-22 prices a recorded completion at the subscription model rate', () => {
  const { input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens } = recorded.usage
  const expected = (input_tokens * DISCOVERY_SONNET_PRICE.input + output_tokens * DISCOVERY_SONNET_PRICE.output
    + cache_creation_input_tokens * DISCOVERY_SONNET_PRICE.input * 2
    + cache_read_input_tokens * DISCOVERY_SONNET_PRICE.input * 0.1) / 1e6
  assert.deepEqual(completionCost(DISCOVERY_SONNET_MODEL, recorded.usage), { usd: expected })
})
