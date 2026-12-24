// Production, 2026-12-24: every scan_traces row of the live search (path scan.discovery) held the request and its leads but no
// spans, so nothing could be learned from it. The live search is the buyer search (DAZL_HERMES_SEARCH=1), whose searches, page
// reads and model questions never passed through the trace recorder. The ask: record every search step (searches, page reads,
// model calls, research per company) with its time, whether it worked and its cost, scrubbed. These tests run the real runJob on
// that path, with capture on, against the in-process search service, model gateway and pages of helpers/search-budget-world.ts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, scanOf, withEnv, world, type ModelCall, type WorldOptions } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'
import type { Span, Trace } from '../lib/evals/trace.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { getTrace, listTraces } = await import('../lib/evals/capture.ts')
const { setDb, sqliteDb } = await import('../lib/db/client.ts')

// What each model question reports it used: three tenths of a cent times its place among the requests, so every call has its own
// price and a company's research cost is the sum of its own calls' prices, read from the world's record of who asked what.
const priced = (call: ModelCall) => costing(0.003 * call.n)
const usdOf = (call: ModelCall) => 0.003 * call.n

async function captured(opts: Partial<WorldOptions> = {}, capture = true) {
  const w = world({ companies: 3, usage: priced, ...opts })
  const previous = globalThis.fetch
  // Every batch of queries the search service was sent, as it was sent.
  const sent: string[][] = []
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.hostname === 'search.fixture.test' && u.pathname === '/search') sent.push((JSON.parse(String(init?.body)) as { queries: string[] }).queries)
    return w.fetch(input, init)
  }
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_TRACE_CAPTURE: capture ? '1' : undefined, DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1', SITECRAWL_ENABLED: '0' }, async () => {
      const scan = await scanOf(w)
      // The trace store is the shared Db layer; here it is the scan's own store, so the trace's lead list is read from it too.
      setDb(sqliteDb(scan.db))
      try {
        const result = await runJob(scan.db, scan.job, scan.deps)
        const db = sqliteDb(scan.db)
        const rows = await listTraces(db, scan.job.user_id)
        const trace = rows.length ? await getTrace(db, scan.job.user_id, rows[0].id) : null
        return { result, scan, w, rows, trace, sent }
      } finally { setDb(null) }
    })
  } finally { globalThis.fetch = previous }
}
const ofKind = (t: Trace, kind: string) => t.spans.filter(s => s.kind === kind)
const close = (a: number | null | undefined, b: number, why: string) => assert.ok(typeof a === 'number' && Math.abs(a - b) < 1e-9, `${why}: ${a} vs ${b}`)

test('the live search records every step: each web search, page read, model question and company research is a timed span', async () => {
  const { result, w, trace, sent } = await captured()
  assert.equal(result, 'done')
  assert.ok(trace, 'the run stored a trace')
  assert.equal(trace.path, 'scan.discovery')
  assert.ok(trace.spans.length > 0, 'the trace has steps')
  for (const s of trace.spans) {
    assert.ok(Number.isInteger(s.start_ms) && s.start_ms >= 0 && Number.isInteger(s.duration_ms) && s.duration_ms >= 0, `${s.id} is timed`)
    assert.equal(s.error, undefined, `${s.kind}:${s.name} worked`)
  }

  // Searches: one span for each batch of queries the search service was sent, with how many results came back for each query.
  const searches = ofKind(trace, 'search').filter(s => s.name === 'web.search')
  assert.ok(sent.length > 0, 'the search asked the search service')
  assert.deepEqual(searches.map(s => JSON.stringify((s.input as { queries: string[] }).queries)).sort(), sent.map(b => JSON.stringify(b)).sort())
  for (const s of searches) assert.deepEqual((s.output as { hits: number[] }).hits, (s.input as { queries: string[] }).queries.map(() => w.docs.length))

  // Model calls: one span for each question the gateway answered, at the price its usage gives.
  const calls = ofKind(trace, 'model_call')
  assert.equal(calls.length, w.calls.length, 'one span per model question')
  assert.deepEqual(calls.map(s => (s.input as { stage: string }).stage).sort(), w.calls.map(c => c.kind).sort())
  assert.deepEqual(calls.map(s => s.cost_usd!.toFixed(6)).sort(), w.calls.map(c => usdOf(c).toFixed(6)).sort())

  // Page reads: the company pages research read, each said to have been read.
  const reads = ofKind(trace, 'page_read')
  assert.ok(reads.length > 0, 'a page read step')
  for (const s of reads) {
    assert.ok(w.docs.some(d => d.url === (s.input as { url: string }).url), String((s.input as { url: string }).url))
    assert.equal((s.output as { read: boolean }).read, true)
  }

  // Research per company: one span for each company researched, its cost the sum of its own model questions.
  const research = ofKind(trace, 'research')
  assert.deepEqual(research.map(s => (s.input as { company: string }).company).sort(), [...w.companies].sort())
  for (const s of research) {
    const company = (s.input as { company: string }).company
    const own = w.calls.filter(c => c.company === company)
    assert.ok(own.length > 0, `${company} asked the model`)
    close(s.cost_usd, own.reduce((sum, c) => sum + usdOf(c), 0), `${company}'s research cost`)
    assert.equal(calls.filter(c => c.parent === s.id && (c.input as { stage: string }).stage === 'buyer_research_turn').length, own.length, `${company}'s questions are inside its research`)
    assert.equal((s.output as { saved: boolean }).saved, true)
  }
})

test('the recorded steps are scrubbed: no page text, prompt, reply, person name or email address is kept', async () => {
  const { trace, w } = await captured()
  assert.ok(trace)
  assert.ok(ofKind(trace, 'page_read').length && ofKind(trace, 'model_call').length && ofKind(trace, 'research').length, 'there are steps to scrub')
  const steps = JSON.stringify(trace.spans)
  const page = await w.readPage(w.docs[0].url)
  for (const kept of ['Dana Ruiz', 'dana.ruiz', w.docs[0].snippet, page!.text, 'BUYER: ', 'EVIDENCE: ', 'Workplace breakfast supplies'])
    assert.ok(!steps.includes(kept), `a step kept ${JSON.stringify(kept)}`)
})

test('a step that fails is recorded as failed, and the search goes on with the other companies', async () => {
  const refused = () => Response.json({ error: 'invalid_completion' }, { status: 400 })
  const { result, trace, w } = await captured({ onModel: call => { if (call.company === 'Buyer 1 Offices') return refused() } })
  assert.equal(result, 'done')
  assert.ok(trace)
  const research = ofKind(trace, 'research')
  const failed = research.find(s => (s.input as { company: string }).company === 'Buyer 1 Offices')!
  assert.match(failed.error ?? '', /buyer_completion_unavailable/)
  const its = ofKind(trace, 'model_call').filter((s: Span) => s.parent === failed.id)
  assert.ok(its.length > 0 && its.every(s => typeof s.error === 'string'), 'its model question failed')
  for (const s of research.filter(s => s !== failed)) assert.equal(s.error, undefined, (s.input as { company: string }).company)
  assert.ok(w.calls.some(c => c.company === 'Buyer 2 Offices'), 'the next company was researched')
})

test('capture off: the live search stores no trace and finds the same leads', async () => {
  const on = await captured()
  const off = await captured({}, false)
  assert.equal(off.rows.length, 0)
  assert.equal(off.result, on.result)
  assert.deepEqual(off.scan.leads().map(l => [l.company, l.review_reason]), on.scan.leads().map(l => [l.company, l.review_reason]))
})
