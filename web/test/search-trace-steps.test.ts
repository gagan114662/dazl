// Production, 2026-12-24: every scan_traces row of the live search (path scan.discovery) held the request and its leads but no
// spans, so nothing could be learned from it. The live search is the buyer search (DAZL_HERMES_SEARCH=1), whose searches, page
// reads and model questions never passed through the trace recorder. The ask: record every search step (searches, page reads,
// model calls, research per company) with its time, whether it worked and its cost, scrubbed. These tests run the real runJob on
// that path, with capture on, against the in-process search service, model gateway and pages of helpers/search-budget-world.ts.
// Then copy those steps to TrajectDB with no page text holding personal details (lib/evals/trajectdb.ts, scripts/traces-to-trajectdb.mts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import https from 'node:https'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { costing, gatewayEnv, scanOf, withEnv, world, type ModelCall, type World, type WorldOptions } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'
import type { Span, Trace } from '../lib/evals/trace.ts'
import { otlpBody, trajectSpans, type OtlpSpan } from '../lib/evals/trajectdb.ts'
import { fetchPageDetailed } from '../lib/scan/fetch-page.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { getTrace, listTraces } = await import('../lib/evals/capture.ts')
const { setDb, sqliteDb } = await import('../lib/db/client.ts')
const { totals } = await import('../lib/evals/trace.ts')

// What each model question reports it used: three tenths of a cent times its place among the requests, so every call has its own
// price and a company's research cost is the sum of its own calls' prices, read from the world's record of who asked what.
const priced = (call: ModelCall) => costing(0.003 * call.n)
const usdOf = (call: ModelCall) => 0.003 * call.n

// parallel: how many companies are researched at once (production's default is 3); 1 keeps the order of the leads fixed.
async function captured(opts: Partial<WorldOptions> = {}, capture = true, parallel = 1, guardedTransport?: (w: World) => void) {
  const w = world({ companies: 3, usage: priced, ...opts })
  guardedTransport?.(w)
  const previous = globalThis.fetch
  // Every batch of queries the search service was sent, as it was sent.
  const sent: string[][] = []
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.hostname === 'search.fixture.test' && u.pathname === '/search') sent.push((JSON.parse(String(init?.body)) as { queries: string[] }).queries)
    return w.fetch(input, init)
  }
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_TRACE_CAPTURE: capture ? '1' : undefined, DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: String(parallel), SITECRAWL_ENABLED: '0' }, async () => {
      const scan = await scanOf(w)
      // The trace store is the shared Db layer; here it is the scan's own store, so the trace's lead list is read from it too.
      setDb(sqliteDb(scan.db))
      try {
        const result = await runJob(scan.db, scan.job, guardedTransport ? { ...scan.deps, fetchPage: undefined } : scan.deps)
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

for (const [fault, start, reason, hops] of [
  ['malformed input', 'https://[invalid', 'skipped_by_rule', 0],
  ['malformed redirect', 'https://evidence.example/jobs', 'skipped_by_rule', 1],
  ['connection reset', 'https://evidence.example/jobs', 'network', 1],
] as const) {
  test(`#2727 classifies ${fault} with one bounded reason`, async t => {
    const request = t.mock.method(https, 'request', (_url: URL, _options: unknown, receive: (response: unknown) => void) => {
      const req = new EventEmitter()
      return Object.assign(req, {
        destroy() {},
        end() {
          if (fault === 'connection reset') req.emit('error', Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }))
          else receive({ statusCode: 302, headers: { location: 'https://[invalid' }, resume() {} })
        },
      })
    })
    const reasons: string[] = []
    const result = await fetchPageDetailed(start, async () => assert.fail('no render for a failed read'), undefined, {
      allow: () => true,
      blocked: () => assert.fail('this is not a blocked site'),
      onFailure: code => reasons.push(code),
    })
    assert.deepEqual(result, { fail: 'error' })
    assert.deepEqual(reasons, [reason])
    assert.equal(request.mock.callCount(), hops)
  })
}

test('the live search records every step: each web search, page read, model question and company research is a timed span', async () => {
  // Companies researched at once, as in production, each answer held a little so their questions overlap: every question
  // must still land inside its own company's research.
  const { result, w, trace, sent } = await captured({ holdMs: 20 }, true, 3)
  assert.equal(result, 'done')
  assert.ok(w.companiesInFlight.peak > 1, 'companies were researched at the same time')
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

// Review of this change: totals() counted only the model spans of the recorded seams, so the buyer search's own questions
// (model_call steps) added nothing to a run's call count or cost.
test('a run\'s totals count each model question the live search asked, at its price', async () => {
  const { w, trace } = await captured()
  assert.ok(trace)
  const t = totals(trace)
  assert.equal(t.model_calls, w.calls.length)
  close(t.cost_usd, w.calls.reduce((sum, c) => sum + usdOf(c), 0), 'the run cost')
  assert.equal(t.cost_complete, true)
})

test('a model question with no known price leaves the run\'s cost incomplete, and the priced ones are still summed', async () => {
  const refused = () => Response.json({ error: 'invalid_completion' }, { status: 400 })
  const { w, trace } = await captured({ onModel: call => { if (call.company === 'Buyer 1 Offices') return refused() } })
  assert.ok(trace)
  const questions = ofKind(trace, 'model_call')
  assert.ok(questions.some(s => s.cost_usd === null), 'a refused question has no price')
  const t = totals(trace)
  assert.equal(t.model_calls, questions.length)
  close(t.cost_usd, w.calls.filter(c => c.company !== 'Buyer 1 Offices').reduce((sum, c) => sum + usdOf(c), 0), 'the answered questions')
  assert.equal(t.cost_complete, false)
})

const attr = (s: OtlpSpan, key: string) => {
  const v = s.attributes.find(a => a.key === key)?.value as Record<string, unknown> | undefined
  return v ? 'intValue' in v ? Number(v.intValue) : Object.values(v)[0] : undefined
}

test('the TrajectDB copy has a span for the run and one for each step, linked, timed and priced as the steps were', async () => {
  const { w, rows, trace } = await captured()
  assert.ok(trace)
  // lead decisions and readiness rows are further children of the run, covered by trace-lead-decisions.test.ts and trace-loop.test.ts
  const spans = trajectSpans(rows[0], trace).filter(s => s.name !== 'lead.decision' && s.name !== 'lead.readiness')
  const [root, ...steps] = spans
  assert.equal(steps.length, trace.spans.length)
  assert.equal(new Set(spans.map(s => s.spanId)).size, spans.length)
  assert.ok(spans.every(s => s.traceId === root.traceId && s.status.code === 1))
  assert.equal(root.parentSpanId, undefined)
  assert.equal(root.name, 'scan.discovery')
  assert.equal(attr(root, 'session.id'), rows[0].job_id)
  assert.equal(attr(root, 'dazl.steps'), trace.spans.length)
  const spent = w.calls.reduce((sum, c) => sum + usdOf(c), 0)
  close(attr(root, 'dazl.cost_usd') as number, spent, 'the run cost')
  close(spans.reduce((sum, s) => sum + ((attr(s, 'gen_ai.usage.cost_usd') as number | undefined) ?? 0), 0), spent, 'the store\'s cost column summed over the run')
  assert.equal(attr(root, 'dazl.cost_complete'), true)
  for (const s of steps) assert.ok(BigInt(s.startTimeUnixNano) >= BigInt(root.startTimeUnixNano) && BigInt(s.endTimeUnixNano) <= BigInt(root.endTimeUnixNano), s.name)

  const kind = (k: string) => steps.filter(s => attr(s, 'dazl.kind') === k)
  const models = kind('model_call')
  assert.deepEqual(models.map(s => (attr(s, 'gen_ai.usage.cost_usd') as number).toFixed(6)).sort(), w.calls.map(c => usdOf(c).toFixed(6)).sort())
  assert.deepEqual(models.map(s => attr(s, 'gen_ai.usage.input_tokens')).sort(), w.calls.map(c => priced(c).input_tokens).sort())
  assert.deepEqual(models.map(s => attr(s, 'dazl.stage')).sort(), w.calls.map(c => c.kind).sort())
  assert.deepEqual(kind('page_read').map(s => attr(s, 'url.domain')).sort(), w.docs.map(d => d.host).sort())
  assert.deepEqual(kind('search').filter(s => s.name === 'web.search').map(s => attr(s, 'dazl.hits')), trace.spans.filter(s => s.name === 'web.search').map(s => (s.input as { queries: string[] }).queries.length * w.docs.length))

  const research = kind('research')
  assert.equal(research.length, w.companies.length)
  const own = w.companies.map(company => w.calls.filter(c => c.company === company).reduce((sum, c) => sum + usdOf(c), 0).toFixed(6)).sort()
  assert.deepEqual(research.map(s => (attr(s, 'dazl.cost_usd') as number).toFixed(6)).sort(), own)
  for (const r of research) {
    assert.equal(r.parentSpanId, root.spanId)
    assert.equal(attr(r, 'dazl.saved'), true)
    assert.equal(models.filter(m => m.parentSpanId === r.spanId).length, 1, 'its question is inside its research')
  }
  assert.equal(models.filter(m => m.parentSpanId === root.spanId).length, w.calls.filter(c => c.company === null).length, 'the other questions belong to the run')
})

// The trace loop (trace-loop.test.ts): the live search's own run records each lead it accepted as a readiness row.
test('the TrajectDB copy of a live search has a readiness row for each lead it accepted', async () => {
  const { w, rows, trace } = await captured()
  assert.ok(trace)
  const spans = trajectSpans(rows[0], trace)
  const ready = spans.filter(s => s.name === 'lead.readiness')
  // Each of the world's companies is saved with its office manager's verified address and a signal with no date.
  assert.deepEqual(ready.map(s => attr(s, 'url.domain')).sort(), w.docs.map(d => d.host).sort())
  for (const s of ready) assert.deepEqual(['dazl.ready', 'dazl.route', 'dazl.has_date', 'dazl.named', 'dazl.reason'].map(k => attr(s, k)), [false, 'own_email', false, true, 'no_usable_date'])
  assert.deepEqual(['ready_count', 'accepted_count', 'named_person_rate', 'reachable_rate', 'failed_steps'].map(k => attr(spans[0], `dazl.${k}`)), [0, 3, 1, 1, 0])
})

test('the TrajectDB copy keeps no page text, prompt, company, person, email address or page address', async () => {
  const { w, rows, trace } = await captured()
  assert.ok(trace)
  // The stored trace keeps companies, page addresses and its leads' (pseudonymised) names and quotes; the copy keeps none.
  const stored = JSON.stringify(trace)
  const held = [...w.companies, ...w.docs.map(d => d.url), String(trace.output!.leads[0].excerpt), trace.output!.leads[0].name]
  const missing = held.filter(p => !stored.includes(p))
  assert.deepEqual(missing, [], 'the stored trace holds what the copy must leave out')
  const page = await w.readPage(w.docs[0].url)
  const copied = JSON.stringify(otlpBody(trajectSpans(rows[0], trace)))
  for (const kept of [...held, w.docs[0].snippet, page!.text, 'Dana Ruiz', 'dana.ruiz', '@', 'BUYER: ', 'EVIDENCE: ', 'Workplace breakfast supplies'])
    assert.ok(!copied.includes(kept), `the copy kept ${JSON.stringify(kept)}`)
})

// Review of this change: the copy carried the request as written (dazl.request), and redaction learns names only from model
// replies and saved leads, so a name in the request of a search that failed early was copied as written.
test('the TrajectDB copy carries no request text: the runs of one request share an id derived from it', async () => {
  const { rows, trace } = await captured()
  assert.ok(trace)
  const request = trace.input.request
  assert.ok(request.trim().length > 0, 'the stored trace keeps the request')
  const copied = JSON.stringify(otlpBody(trajectSpans(rows[0], trace)))
  assert.ok(!copied.includes(request), `the copy kept the request ${JSON.stringify(request)}`)
  const group = (t: Trace) => attr(trajectSpans(rows[0], t)[0], 'trajectdb.rollout_group_id')
  const again = await captured()
  assert.ok(again.trace)
  assert.equal(again.trace.input.request, request)
  assert.equal(typeof group(trace), 'string')
  assert.equal(group(again.trace), group(trace), 'a second run of the same request')
  assert.notEqual(group({ ...trace, input: { ...trace.input, request: `${request} offices` } }), group(trace), 'another request')
})

// Review of this change: a top-level plan query can repeat the request, so the copy counts queries and never copies them.
test('the TrajectDB copy counts a plan\'s queries and carries none of their text', async () => {
  const { rows, trace } = await captured()
  assert.ok(trace)
  const secret = 'made-up request wording zq7'
  const spans = trace.spans.map(s => s.name === 'web.search' ? { ...s, input: { ...(s.input as object), queries: [secret, `${secret} offices`] } } : s)
  const out = trajectSpans(rows[0], { ...trace, input: { ...trace.input, request: secret }, spans })
  assert.ok(!JSON.stringify(otlpBody(out)).includes(secret), 'the copy kept a plan query')
  const counts = out.filter(s => attr(s, 'dazl.step') === 'web.search').map(s => attr(s, 'dazl.queries'))
  assert.ok(counts.length > 0)
  assert.ok(counts.every(c => c === 2), `query counts ${JSON.stringify(counts)}`)
})

test('the TrajectDB copy marks a failed step failed with its code', async () => {
  const refused = () => Response.json({ error: 'invalid_completion' }, { status: 400 })
  const { rows, trace } = await captured({ onModel: call => { if (call.company === 'Buyer 1 Offices') return refused() } })
  assert.ok(trace)
  const spans = trajectSpans(rows[0], trace)
  const failed = trace.spans.filter(s => s.error).map(s => `${s.kind}:buyer_completion_unavailable`)
  assert.ok(failed.length > 0)
  assert.deepEqual(spans.filter(s => s.status.code === 2).map(s => `${attr(s, 'dazl.kind')}:${'message' in s.status ? s.status.message : ''}`).sort(), failed.sort())
  assert.equal(attr(spans[0], 'dazl.failed_steps'), failed.length)
  assert.equal(spans[0].status.code, 1, 'the run went on')
})

test('the TrajectDB copy refuses a real run trace that was not redacted', () => {
  const t: Trace = { v: 1, kind: 'dazl.trace', id: 't1', path: 'scan.discovery', synthetic: false, redacted: false, started_at: '2026-12-24T02:06:14.000Z', agent: { commit: null }, input: { request: 'x', as_of: '2026-12-24T02:06:14.000Z' }, spans: [] }
  assert.throws(() => trajectSpans({ id: 't1', job_id: 'j1', attempt: 1, created_at: 1798078000 }, t), /unredacted/)
})

test('#2727 a guarded retry exports its final result, not its first transport error', async t => {
  const attempts = new Map<string, number>()
  const { rows, trace, w } = await captured({ companies: 2 }, true, 1, world => {
    t.mock.method(https, 'request', (url: URL, _options: unknown, receive: (response: unknown) => void) => {
      const req = new EventEmitter()
      return Object.assign(req, {
        destroy() {},
        end() {
          const doc = world.docs.find(doc => doc.host === url.hostname)
          assert.ok(doc, 'only a fixture company may be read')
          const n = (attempts.get(url.href) ?? 0) + 1
          attempts.set(url.href, n)
          const code = url.href !== doc.url ? null : n === 1 ? 'ECONNRESET' : n === 2 && doc === world.docs[1] ? 'ETIMEDOUT' : null
          if (code) return void req.emit('error', Object.assign(new Error(`read ${code}`), { code }))
          const html = `<title>${doc.title}</title><p>${doc.snippet}</p>`
          const res = Readable.from([Buffer.from(html)])
          receive(Object.assign(res, { statusCode: 200, headers: { 'content-type': 'text/html' } }))
        },
      })
    })
  })
  assert.ok(trace)
  const reads = trajectSpans(rows[0], trace).filter(span => span.name === 'page.read')
  const [recovered, timedOut] = w.docs
  assert.ok((attempts.get(recovered.url) ?? 0) >= 2)
  assert.ok((attempts.get(timedOut.url) ?? 0) >= 2)
  const first = reads.filter(span => attr(span, 'url.domain') === recovered.host)
  assert.ok(first.some(span => attr(span, 'dazl.read') === true))
  assert.ok(first.every(span => span.status.code === 1 && attr(span, 'dazl.reason') === undefined))
  assert.deepEqual(reads.filter(span => attr(span, 'url.domain') === timedOut.host && span.status.code === 2)
    .map(span => [attr(span, 'dazl.read'), attr(span, 'dazl.reason')]), [[false, 'timeout']])
})

test('#2727 failed page spans copy one bounded reason without the page path', async () => {
  const { rows, trace } = await captured()
  assert.ok(trace)
  const page = trace.spans.find(span => span.name === 'page.read')
  assert.ok(page)
  const reasons = ['blocked', 'not_found', 'timeout', 'too_large', 'not_html', 'network', 'skipped_by_rule', 'other']
  const exports = trajectSpans(rows[0], { ...trace, spans: [...reasons, 'unread', 'error', 'private_customer_handle', 'internal-host.example', '/private/page'].map((error, i) => ({
    ...page, id: String(i), name: i % 2 ? 'page.public_reader' : 'page.read', error,
    input: { url: 'https://example.test/private-page-address?source=do-not-copy' },
  })) }).filter(span => span.name === 'page.read' || span.name === 'page.public_reader')
  const categories = [...reasons, undefined, undefined, undefined, undefined, undefined]
  assert.deepEqual(exports.map(span => attr(span, 'dazl.reason')), categories)
  assert.deepEqual(exports.map(span => span.status), categories.map(reason => ({ code: 2, message: reason ?? 'other' })))
  assert.ok(exports.every(span => attr(span, 'dazl.ok') === false))
  assert.doesNotMatch(JSON.stringify(otlpBody(exports)), /private-page-address|do-not-copy|private_customer_handle|internal-host\.example|\/private\/page/)
})

// Runs the copy script on these input lines against a stand-in store on this machine that answers each batch with `status`.
async function copyScript(input: string, status: number) {
  const got: { path: string; auth: string; body: { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] } }[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => { got.push({ path: req.url!, auth: String(req.headers.authorization), body: JSON.parse(body) }); res.writeHead(status, { 'content-type': 'application/json' }).end('{}') })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const dir = mkdtempSync(join(tmpdir(), 'trajectdb-copy-'))
  try {
    writeFileSync(join(dir, 'key'), `${STORE_KEY}\n`)
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/traces-to-trajectdb.mts'], {
      env: { ...process.env, TRAJECTDB_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}`, TRAJECTDB_KEY_FILE: join(dir, 'key') },
    })
    let out = ''
    child.stdout.on('data', (c: Buffer) => { out += c })
    child.stderr.on('data', (c: Buffer) => { out += c })
    child.stdin.end(input)
    const code = await new Promise<number | null>(r => child.on('close', r))
    return { code, out, got }
  } finally {
    server.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
const STORE_KEY = 'fixture-trajectdb-key'

test('the copy script sends each stored row to TrajectDB with its key and prints counts only', async () => {
  const { rows, trace } = await captured()
  assert.ok(trace)
  const row = { ...rows[0], trace: JSON.stringify(trace) }
  const unredacted = { ...rows[0], id: 'other', trace: JSON.stringify({ ...trace, redacted: false }) }
  const { code, out, got } = await copyScript(`${JSON.stringify(row)}\n${JSON.stringify(unredacted)}\n`, 200)
  assert.equal(code, 1, 'a refused row fails the run')
  assert.equal(got.length, 1)
  assert.equal(got[0].path, '/v1/traces')
  assert.equal(got[0].auth, `Bearer ${STORE_KEY}`)
  assert.equal(got[0].body.resourceSpans[0].scopeSpans[0].spans.filter((s: { name: string }) => s.name !== 'lead.decision' && s.name !== 'lead.readiness').length, trace.spans.length + 1)
  assert.match(out, new RegExp(`"rows":2,"copied":1,"steps":${trace.spans.length},"failed_steps":0,"refused":1`))
  assert.ok(!out.includes(STORE_KEY) && !out.includes(trace.input.request), out)
})

// Review of this change: a refused batch was counted against the row being read and the rows before it were still reported copied.
test('a store that refuses the copy fails the run and reports nothing copied', async () => {
  const { rows, trace } = await captured()
  assert.ok(trace)
  const { code, out, got } = await copyScript(`${JSON.stringify({ ...rows[0], trace: JSON.stringify(trace) })}\n`, 500)
  assert.equal(code, 1)
  assert.equal(got.length, 1, 'the batch was offered once')
  assert.match(out, /"trajectdb_copy":"send_failed","rows":1,"copied":0,"refused":0,"error":"trajectdb_http_500"/)
  assert.ok(!out.includes('"trajectdb_copy":"done"'), out)
})
