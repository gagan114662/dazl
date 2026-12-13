// What a cached part of a prompt costs, as the provider prices it (platform.claude.com/docs/en/build-with-claude/prompt-caching,
// read 2026-12-13): a part kept for five minutes is written at 1.25x the input price, one kept for an hour at 2x, and a part read
// back costs 0.1x. The provider's usage report says how its writes divide; a report that does not is priced at the higher rate.
import test from 'node:test'
import assert from 'node:assert/strict'
import { modelCostUsd, servedCostUsd } from '../lib/scan/spend-cap.ts'
import { CACHE_READ_FACTOR, CACHE_WRITE_5M_FACTOR, CACHE_WRITE_FACTOR, completionCost } from '../lib/llm/spend-pricing.ts'

const near = (a: number | null, b: number) => a !== null && Math.abs(a - b) < 1e-12
const usd = (c: ReturnType<typeof completionCost>) => ('usd' in c ? c.usd : null)

test('the three rates are the provider\'s', () => {
  assert.equal(CACHE_WRITE_5M_FACTOR, 1.25)
  assert.equal(CACHE_WRITE_FACTOR, 2)
  assert.equal(CACHE_READ_FACTOR, 0.1)
})

test('a usage report that says how its cache writes divide is priced part by part', () => {
  // the second turn of a real exchange on 2026-12-13: 589 tokens written for five minutes, 3,578 read back, 17 new
  const turn = { input_tokens: 17, output_tokens: 4, cache_read_input_tokens: 3578, cache_creation_input_tokens: 589, cache_creation: { ephemeral_5m_input_tokens: 589, ephemeral_1h_input_tokens: 0 } }
  const expected = (17 * 3 + 4 * 15 + 589 * 3 * 1.25 + 3578 * 3 * 0.1) / 1e6
  assert.ok(near(servedCostUsd('claude-sonnet-4-6', turn), expected))
  assert.ok(near(usd(completionCost('claude-sonnet-4-6', turn)), expected))
  // an hour's keeping costs twice the input price, and a report may hold both
  const both = { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 300, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 200 } }
  assert.ok(near(servedCostUsd('claude-haiku-4-5', both), (10 + 100 * 1.25 + 200 * 2) / 1e6))
  assert.ok(near(usd(completionCost('claude-haiku-4-5', both)), (10 + 100 * 1.25 + 200 * 2) / 1e6))
  // only the division, no total: the division is the count
  assert.ok(near(servedCostUsd('claude-sonnet-4-6', { input_tokens: 0, output_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 1000 } }), 1000 * 3 * 1.25 / 1e6))
})

test('a report that does not say, or whose division does not add up to its count, is priced at the higher rate', () => {
  const plain = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 20 }
  assert.ok(near(servedCostUsd('claude-sonnet-4-5', plain), (100 * 3 + 10 * 15 + 20 * 3 * 2 + 50 * 3 * 0.1) / 1e6))
  assert.ok(near(usd(completionCost('claude-sonnet-4-5', plain)), (100 * 3 + 10 * 15 + 20 * 3 * 2 + 50 * 3 * 0.1) / 1e6))
  // fewer tokens explained than counted, or more: nothing is taken on trust, the larger number is written at 2x
  for (const [count, five, hour, charged] of [[500, 100, 0, 500], [100, 500, 0, 500], [100, 60, 60, 120]] as const) {
    const u = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: count, cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour } }
    assert.ok(near(servedCostUsd('claude-sonnet-4-6', u), charged * 3 * 2 / 1e6), JSON.stringify(u))
    assert.ok(near(usd(completionCost('claude-sonnet-4-6', u)), charged * 3 * 2 / 1e6), JSON.stringify(u))
  }
})

test('a division that is not a count of tokens makes the cost unknown, never a lower one', () => {
  for (const bad of [{ ephemeral_5m_input_tokens: -1 }, { ephemeral_5m_input_tokens: NaN }, { ephemeral_1h_input_tokens: '5' }, 'x', 7, []]) {
    const u = { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 100, cache_creation: bad } as never
    assert.equal(servedCostUsd('claude-sonnet-4-6', u), null, JSON.stringify(bad))
    assert.deepEqual(completionCost('claude-sonnet-4-6', u), { unknown: 'invalid_usage' }, JSON.stringify(bad))
  }
  // absent or null: the report simply does not say
  assert.ok(near(servedCostUsd('claude-sonnet-4-6', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 10, cache_creation: null } as never), 10 * 3 * 2 / 1e6))
})

test('before a call, text marked for the cache is reserved at the price of writing it', () => {
  const prompt = 'x'.repeat(40_000)
  const plain = modelCostUsd('claude-sonnet-4-6', prompt, 4096)
  assert.ok(near(plain, ((40_000 + 1000) * 3 + 4096 * 15) / 1e6), 'nothing marked: as it always was')
  assert.ok(near(modelCostUsd('claude-sonnet-4-6', prompt, 4096, 0), plain))
  // 30,000 bytes marked: they may all be written (a first turn, or a cache that has lapsed), at 1.25x
  assert.ok(near(modelCostUsd('claude-sonnet-4-6', prompt, 4096, 30_000), ((40_000 + 1000 + 30_000 * 0.25) * 3 + 4096 * 15) / 1e6))
  // never more marked than there is, and never a negative or broken count
  assert.ok(near(modelCostUsd('claude-sonnet-4-6', prompt, 4096, 90_000), ((40_000 + 1000 + 40_000 * 0.25) * 3 + 4096 * 15) / 1e6))
  for (const bad of [-1, NaN, Infinity, 1.5]) assert.throws(() => modelCostUsd('claude-sonnet-4-6', prompt, 4096, bad), (e: unknown) => (e as { reason?: string }).reason === 'cost_invalid', String(bad))
  // a real turn never costs more than its reservation: the whole prompt written, at four bytes a token or at one
  const real = servedCostUsd('claude-sonnet-4-6', { input_tokens: 0, output_tokens: 4096, cache_creation_input_tokens: 40_000, cache_creation: { ephemeral_5m_input_tokens: 40_000, ephemeral_1h_input_tokens: 0 } })!
  assert.ok(real <= modelCostUsd('claude-sonnet-4-6', prompt, 4096, 40_000))
})
