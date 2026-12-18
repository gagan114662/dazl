import assert from 'node:assert/strict'
import test from 'node:test'
import { answerVenuesAside } from './helpers/venues-aside.ts'
import { sourceRounds, recoveryReason, prioritizeSources, queryKey } from '../lib/search/recovery.ts'
import { discoverCounts } from '../lib/discover/card.ts'
answerVenuesAside()
process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
process.env.DAZL_BUYER_RESEARCH_AGENT = '1'
process.env.DAZL_SEARCH_QUERIES = '6'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')

test('a final batch stays inside the original budget and does not repeat earlier queries', () => {
  const qs = ['A', ' B  C ', 'a', 'b c', 'D', 'E']
  assert.deepEqual(sourceRounds(qs), { initial: ['A', ' B  C ', 'D'], reserve: ['E'] })
  for (let count = 1; count <= 400; count++) {
    const { initial, reserve } = sourceRounds(Array.from({ length: count }, (_, i) => String(i)))
    assert.equal(initial.length + reserve.length, count)
    assert.ok(reserve.length <= 3)
    assert.equal(Math.ceil(initial.length/3) + Number(!!reserve.length), Math.ceil(count/3))
  }
})

test('diagnose the losses independently without changing a grade or inventing a query', () => {
  const seen = { proposals: 2, accepted: 1, confirmed: 1, named: 1, dated: 1, datedNeeded: true }
  assert.equal(recoveryReason(null, { ...seen, proposals: 0 }), 'extraction')
  assert.equal(recoveryReason(null, { ...seen, accepted: 0 }), 'fit')
  assert.equal(recoveryReason(null, { ...seen, named: 0 }), 'identity')
  assert.equal(recoveryReason(null, { ...seen, dated: 0 }), 'timing')
  assert.equal(recoveryReason(discoverCounts(['no_contact']), seen), 'contact')
  const q = ['Anytown team', 'Anytown careers']
  assert.deepEqual(prioritizeSources(q, 'timing'), [q[1], q[0]])
  assert.deepEqual(prioritizeSources(q, 'identity'), q)
})

async function attempt(ready: boolean, mode: 'ok' | 'abort' | 'unavailable' = 'ok') {
  const original = globalThis.fetch, batches: string[][] = []
  const stop = new AbortController()
  const url = 'https://members.fixture.test/directory'
  let classified = 0
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true})
    if (!init?.body) return new Response('ok')
    const b = JSON.parse(String(init.body))
    if (u.hostname === 'search.fixture.test') {
      batches.push(b.queries)
      if (mode === 'unavailable') return new Response(null, { status: 403 })
      return Response.json(Object.fromEntries(b.queries.map((q: string) =>
        [q, batches.length === 1 ? [] : [{ url, title: 'Local members', snippet: 'Member firms in Anytown' }]])))
    }
    if (b.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({ seller_category: 'supplier', buyer_types: ['member firms'], buyer_contacts: ['Manager'], location: 'Anytown', search_queries: ['member firms Anytown'] }) })
    if (b.response_kind === 'buyer_candidates') { classified++; return Response.json({ text: '{"candidates":[]}' }) }
    return Response.json({ text: '{}' })
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery(
      { query: 'supplier Anytown', offer: 'Supplies for member firms' },
      { apiKey: 'fixture', signal: stop.signal, readyTarget: 1,
        readPage: async () => ({ url, title: 'Local members', text: 'Anytown member firms', page_age: null }),
        readYield: async () => {
          if (mode === 'abort') stop.abort()
          return discoverCounts(ready ? ['ready_email'] : ['research', 'no_contact', 'review'])
        } }))
    return { result, batches, classified }
  } finally { globalThis.fetch = original }
}

test('no Ready result uses a different source group and classifies only its unseen page once', async () => {
  const { result, batches, classified } = await attempt(false)
  assert.equal(result.stop, 'end_turn', result.failure?.message)
  assert.deepEqual(batches.map(b => b.length), [3, 3])
  assert.equal(new Set(batches.flat().map(queryKey)).size, 6)
  assert.equal(result.passes, 2)
  assert.equal(result.recovery?.first_ready, 0)
  assert.equal(result.recovery?.new_urls, 1)
  assert.equal(result.recovery?.outcome, 'coverage_limit')
  assert.doesNotMatch(JSON.stringify(result.recovery), /Anytown|fixture/)
  assert.equal(classified, 1)
  assert.equal(result.leads.length, 0)
})

test('stored Ready target, a stop or a failed first turn prevents further dispatch', async () => {
  const success = await attempt(true)
  assert.equal(success.batches.length, 1)
  assert.equal(success.result.recovery?.outcome, 'target')
  for (const mode of ['abort', 'unavailable'] as const) {
    const { batches, result } = await attempt(false, mode)
    assert.equal(batches.length, 1)
    assert.equal(result.stop, 'error')
  }
})
