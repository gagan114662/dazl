// The second search round in a real scan job (lib/scan/runner.ts): the stored Ready count, the job's own time limit and the
// saved report. The first round's research takes twelve minutes on a moved clock, as it did in production on 2026-12-18.
import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT, gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
import { queryKey, type RecoveryReport } from '../lib/search/recovery.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const MINUTE = 60_000

async function scan(companies: number, jobBudgetMs?: number) {
  const realFetch = globalThis.fetch, realNow = Date.now
  let ahead = 0
  const batches: string[][] = []
  const w = world({ companies, onModel: call => { if (call.kind === 'buyer_research_turn' && !ahead) ahead = 12 * MINUTE } })
  Date.now = () => realNow() + ahead
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    if (path === '/health') return Response.json({ ...CONTRACT, qualify: 'v1' })
    const body = JSON.parse(String(init?.body))
    if (path === '/search') batches.push(body.queries)
    // A profile fit makes an undated lead Ready, by the same stored rule the Leads page reads.
    if (body.response_kind === 'buyer_qualify') {
      const company = w.docs.find(d => body.prompt.includes(d.snippet))!
      return Response.json({ model: CONTRACT.model, usage: { input_tokens: 1, output_tokens: 1 },
        text: JSON.stringify({ sells: 'office services', sells_to: null, verdict: 'MATCH', score: 90, deciding_quote: company.snippet }) })
    }
    return w.fetch(input, init)
  }) as typeof fetch
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SEARCH_QUERIES: '6' }, async () => {
      const s = await scanOf(w)
      assert.equal(await runJob(s.db, s.job, { ...s.deps, ...(jobBudgetMs ? { jobBudgetMs } : {}) }), 'done')
      return { batches, leads: s.leads(), calls: w.calls, recovery: s.report().discover?.recovery as RecoveryReport }
    })
  } finally { globalThis.fetch = realFetch; Date.now = realNow }
}

test('a job with too few stored Ready leads after a long first round asks its reserved questions once', async () => {
  const { batches, leads, calls, recovery } = await scan(2)
  assert.deepEqual([recovery.first_ready, recovery.target, recovery.second_queries], [2, 5, 3])
  assert.deepEqual(batches.map(b => b.length), [3, 3])
  assert.equal(new Set(batches.flat().map(queryKey)).size, 6)
  assert.equal(leads.length, 2)
  assert.equal(calls.filter(c => c.kind === 'buyer_research_turn').length, 2, 'pages and companies already checked are not checked again')
})

test('a job that already stored enough Ready leads asks nothing more', async () => {
  const { batches, recovery } = await scan(5)
  assert.equal(recovery.outcome, 'target')
  assert.equal(batches.length, 1)
})

test('a job near its own time limit finishes with what it has instead of starting a second round', async () => {
  const near = await scan(2, 20 * MINUTE)
  assert.equal(near.recovery.outcome, 'time_limit')
  assert.equal(near.batches.length, 1)
  assert.equal(near.leads.length, 2)
  assert.equal((await scan(2, 30 * MINUTE)).batches.length, 2)
})
