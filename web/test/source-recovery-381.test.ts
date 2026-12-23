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

// Production, 2026-12-18 to 22: all three searches that got this far had no Ready
// lead, had researched companies for 3 to 33 minutes, and sent no second query.
// Only the clock is moved. Discovery, admission and research are the real code.
const MINUTE = 60_000
async function slowSearch(o: { firstRound?: number; ready?: number; target?: number; timeLeft?: number; companies?: number; secondGroup?: number; spent?: boolean; stopInSecond?: boolean } = {}) {
  const realFetch = globalThis.fetch, realNow = Date.now
  let ahead = 0, groups = 0
  const batches: string[][] = [], stop = new AbortController()
  const page = (n: number) => `https://list${n}.fixture.test/members`
  Date.now = () => realNow() + ahead
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true})
    if (!init?.body) return new Response('ok')
    const b = JSON.parse(String(init.body))
    if (u.hostname === 'search.fixture.test') {
      batches.push(b.queries)
      if (batches.length === 2 && o.stopInSecond) stop.abort()
      const pages = batches.length === 1 ? [0] : Array.from({ length: 14 }, (_, i) => i + 1)
      return Response.json(Object.fromEntries(b.queries.map((q: string, i: number) =>
        [q, i ? [] : pages.map(n => ({ url: page(n), title: 'Local members', snippet: 'Member firms in Anytown' }))])))
    }
    if (b.response_kind === 'buyer_company_plan') return Response.json({
      model: 'claude-sonnet-4-6', usage: { input_tokens: o.spent ? 320_000 : 1, output_tokens: 1 },
      text: JSON.stringify({ seller_category: 'supplier', buyer_types: ['member firms'], buyer_contacts: ['Manager'], location: 'Anytown', search_queries: ['member firms Anytown'] }) })
    if (b.response_kind === 'buyer_candidates') {
      groups++
      ahead += batches.length === 1 ? o.firstRound ?? 12 * MINUTE : o.secondGroup ?? 0
      const names = batches.length === 1 ? [] : ['Alder', 'Birch', 'Cedar', 'Dogwood', 'Elm', 'Fir'].slice(0, o.companies ?? 0)
      const seen = /https:\/\/list\d+\.fixture\.test\/members/.exec(b.prompt.slice(b.prompt.lastIndexOf('EVIDENCE:')))![0]
      return Response.json({ text: JSON.stringify({ candidates: names.map(n => ({ entity: 'single_organisation', company: n + ' Joinery', evidence_url: seen, signal: 'Listed member firm', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' })) }) })
    }
    return Response.json({ text: '{}' })
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery(
      { query: 'supplier Anytown', offer: 'Supplies for member firms' },
      { apiKey: '', signal: stop.signal, readyTarget: o.target ?? 5,
        ...(o.timeLeft === undefined ? {} : { timeLeft: () => o.timeLeft! }),
        readPage: async url => ({ url, title: 'Local members', text: 'Anytown member firms', page_age: null }),
        readYield: async () => discoverCounts(Array.from({ length: o.ready ?? 0 }, () => 'ready_email' as const)) }))
    return { result, batches, groups }
  } finally { globalThis.fetch = realFetch; Date.now = realNow }
}

test('a first round that took as long as production still gets its second round', async () => {
  for (const minutes of [4, 12, 38]) {
    const { result, batches, groups } = await slowSearch({ firstRound: minutes * MINUTE })
    assert.equal(result.stop, 'end_turn', result.failure?.message)
    assert.deepEqual(batches.map(b => b.length), [3, 3], `${minutes} minutes`)
    assert.equal(new Set(batches.flat().map(queryKey)).size, 6, 'no first-round question is asked again')
    assert.equal(result.recovery?.second_queries, 3)
    assert.equal(result.recovery?.new_urls, 14)
    assert.equal(result.recovery?.outcome, 'coverage_limit')
    assert.equal(result.passes, 2)
    assert.equal(groups, 4, 'one group in the first round, three for 14 new pages')
  }
})

test('enough Ready leads, a used-up budget or a stop still prevent more work after a slow first round', async () => {
  const enough = await slowSearch({ ready: 5 })
  assert.equal(enough.batches.length, 1)
  assert.equal(enough.result.recovery?.outcome, 'target')
  const spent = await slowSearch({ spent: true })
  assert.equal(spent.batches.length, 1)
  assert.equal(spent.groups, 0)
  assert.equal(spent.result.budget_stop?.reason, 'scan_spend_cap')
  const stopped = await slowSearch({ stopInSecond: true })
  assert.equal(stopped.batches.length, 2)
  assert.equal(stopped.groups, 1)
  assert.equal(stopped.result.stop, 'error')
})

test('the job deadline decides whether a second round may start', async () => {
  const late = await slowSearch({ timeLeft: 9 * MINUTE })
  assert.equal(late.batches.length, 1)
  assert.equal(late.result.recovery?.outcome, 'time_limit')
  assert.deepEqual(late.result.cut_short, ['companies_unchecked'])
  assert.equal((await slowSearch({ timeLeft: 11 * MINUTE })).batches.length, 2)
})

test('the second round researches at most two companies for each missing Ready lead', async () => {
  const { result } = await slowSearch({ target: 5, ready: 3, companies: 6 })
  assert.equal(result.sorting?.accepted, 4)
  assert.equal(result.recovery?.outcome, 'admission_limit')
})

test('the second round takes up no new pages after its five minutes', async () => {
  const { result, groups } = await slowSearch({ secondGroup: 6 * MINUTE })
  assert.equal(groups, 2)
  assert.equal(result.recovery?.outcome, 'time_limit')
  assert.deepEqual(result.cut_short, ['companies_unchecked'])
})
