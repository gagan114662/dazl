import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { CONTRACT, GATEWAY, gatewayEnv, scanOf, withEnv, world, type Scan, type WorldOptions } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob, claimKeyedJob } = await import('../lib/scan/runner.ts')
const { createQueryJob, cancelJob } = await import('../lib/scan/store.ts')
const { reserveScanSpend } = await import('../lib/scan/spend-cap.ts')
const { sqliteDb } = await import('../lib/db/client.ts')
const { saveKey } = await import('../lib/llm/key-store.ts')
const { listLeads } = await import('../lib/scan/store-db.ts')
const { retrySearchBody } = await import('../lib/scan/retry-same-search.ts')
const unavailable = () => Response.json({ error: 'completion_unavailable' }, { status: 502 })
const timedOutTurn = () => Response.json({ error: 'codex_turn_timeout' }, { status: 504 })

type Settings = {
  qualify?: boolean
  // Asks each company's fit-and-area question before its research, as production does (off in the shared world).
  fit?: boolean
  metered?: boolean
  parallel?: number
  stall?: boolean
  healthAfterTwo?: () => Response
  onScan?: (scan: Scan) => void
  retry?: (scan: Scan) => Promise<void>
}
async function run(opts: Partial<WorldOptions>, { qualify, fit, metered, parallel = 1, stall, healthAfterTwo, onScan, retry }: Settings = {}) {
  const previous = globalThis.fetch
  const w = world({ companies: 6, ...opts })
  const signals: (AbortSignal | null | undefined)[] = []
  const modelSignals: (AbortSignal | null | undefined)[] = []
  const deadlines: number[] = []
  globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).pathname === '/health') {
      signals.push(init?.signal)
      if (healthAfterTwo && w.calls.filter(c => c.kind === 'buyer_research_turn').length >= 2) return healthAfterTwo()
      return Response.json({ ...CONTRACT, codex_test: true, ...(qualify ? { qualify: 'v1' } : {}) })
    }
    if (String(input) !== GATEWAY) return w.fetch(input, init)
    signals.push(init?.signal)
    modelSignals.push(init?.signal)
    deadlines.push(Number(new Headers(init?.headers).get('X-Dazl-Deadline-Ms')))
    const response = await w.fetch(input, init)
    if (stall && w.calls.at(-1)?.company === 'Buyer 2 Offices') {
      // Headers arrived but the body never finished. Keep the event loop alive
      // until the caller's signal fires, with an independent test deadline.
      return new Response(new ReadableStream({ start(controller) {
        const timer = setTimeout(() => controller.error(new Error('No deadline')), 2000)
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          controller.error(init.signal!.reason)
        }, { once: true })
      } }))
    }
    if (metered || !response.ok) return response
    assert.equal(JSON.parse(String(init?.body)).transport, 'codex')
    return Response.json({ ...await response.json(), model: 'chatgpt-codex' })
  }
  try {
    return await withEnv({
      DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: String(parallel),
      DAZL_BUYER_QUALIFY: '1', DAZL_BUYER_FIT_CHECK: fit ? '1' : '0', DAZL_CHATGPT_TEST_USERS: metered ? undefined : 'acct-ordinary',
      DAZL_SUBSCRIPTION_LINK_TIMEOUT_MS: stall ? '30' : undefined, SITECRAWL_ENABLED: '0',
    }, async () => {
      const scan = await scanOf(w)
      onScan?.(scan)
      const result = await runJob(scan.db, scan.job, scan.deps)
      await retry?.(scan)
      return { result, scan, w, signals, modelSignals, deadlines }
    })
  } finally { globalThis.fetch = previous }
}

for (const stage of ['buyer_research_turn', 'buyer_qualify']) {
  test(`a reaped private ${stage} gets one separately reserved attempt within the original deadline`, async t => {
    let questions = 0, observed!: Scan
    const logs: string[] = []
    for (const level of ['info', 'warn'] as const) t.mock.method(console, level, (entry: string) => logs.push(entry))
    const { scan, result, w, modelSignals, deadlines } = await run({ companies: 1, onModel: call => {
      if (call.kind !== stage) return
      if (++questions === 1) return timedOutTurn()
      const calls = observed.calls()
      assert.equal(calls.length, call.n, 'the retry has its own reservation before dispatch')
      assert.equal(calls.at(-2)?.status, 'settled')
      assert.equal(calls.at(-2)?.actual_usd, 0)
      assert.equal(calls.at(-1)?.status, 'reserved')
      if (stage === 'buyer_qualify') return Response.json({ text: '{}' })
    } }, { qualify: stage === 'buyer_qualify', onScan: active => { observed = active } })
    assert.equal(questions, 2)
    assert.equal(result, 'done')
    assert.equal(scan.row().error, null)
    assert.deepEqual(scan.leads().map(l => l.company), w.companies)
    assert.equal(scan.calls().length, w.calls.length)
    assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
    assert.equal(scan.report().discover?.requests, w.calls.length)
    const [first, second] = w.calls.filter(c => c.kind === stage).map(c => modelSignals[c.n - 1])
    assert.ok(first)
    assert.equal(first, second)
    const turns = w.calls.filter(c => c.kind === stage).map(c => deadlines[c.n - 1])
    assert.ok(turns[0] > Date.now())
    assert.equal(turns[0], turns[1], 'a retry cannot refresh the gateway deadline')
    const timeoutLogs = logs.filter(s => s.includes('"buyer_research_timeout"')).map(s => JSON.parse(s))
    assert.deepEqual(timeoutLogs, [{ type: 'buyer_research_timeout', stage, attempt: 1, retry: true }])
    assert.equal(logs.some(s => s.includes('buyer_completion_rejected')), false)
  })
}

// #2326, from a production search: one company's research turn was stopped by the gateway twice (504 codex_turn_timeout)
// while another company's research confirmed it in the same second. That one company is skipped; the search goes on.
test('#2326 a company whose turn is reaped twice is skipped and the search finishes with the others', async t => {
  let release!: () => void
  const both = new Promise<void>(resolve => { release = resolve })
  const logs: string[] = []
  for (const level of ['info', 'warn'] as const) t.mock.method(console, level, (entry: string) => logs.push(entry))
  const { scan, result, w } = await run({ onModel: async call => {
    if (call.company === 'Buyer 0 Offices') { await both; return timedOutTurn() }
    if (call.company === 'Buyer 1 Offices') {
      release()
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  } }, { parallel: 2 })
  assert.equal(result, 'done')
  assert.equal(scan.row().error, null)
  assert.deepEqual(scan.leads().map(l => l.company).sort(), w.companies.slice(1))
  assert.equal(scan.report().discover?.shown, 5)
  assert.deepEqual(scan.report().discover?.cut_short, ['companies_unchecked'], 'the result says a company went unchecked')
  assert.equal(w.calls.filter(c => c.company === w.companies[0]).length, 2, 'one retry, never a third turn')
  assert.equal(scan.calls().length, w.calls.length)
  assert.equal(scan.report().discover?.requests, w.calls.length)
  assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
  const parsed = logs.filter(s => /"buyer_research_(timeout|unavailable)"/.test(s)).map(s => JSON.parse(s))
  assert.deepEqual(parsed.map(e => e.type === 'buyer_research_timeout' ? [e.type, e.attempt, e.retry] : [e.type, e.status]), [
    ['buyer_research_timeout', 1, true], ['buyer_research_timeout', 2, false], ['buyer_research_unavailable', 504],
  ])
})

test('#2326 a confirmed company whose follow-up turn is reaped twice keeps its lead', async () => {
  const { scan, result, w } = await run({
    twoTurns: company => company === 'Buyer 0 Offices',
    onModel: call => { if (call.company === 'Buyer 0 Offices' && call.turn >= 2) return timedOutTurn() },
  })
  assert.equal(result, 'done')
  assert.deepEqual(scan.leads().map(l => l.company).sort(), w.companies)
  assert.equal(w.calls.filter(c => c.company === w.companies[0]).length, 3)
})

test('#2326 three companies reaped twice in a row are an outage: research stops and keeps what was confirmed', async () => {
  const stalled = ['Buyer 2 Offices', 'Buyer 3 Offices', 'Buyer 4 Offices']
  const { scan, result, w } = await run({ onModel: call => { if (stalled.includes(call.company ?? '')) return timedOutTurn() } })
  assert.equal(result, 'failed')
  assert.equal(scan.row().error, 'research_interrupted')
  assert.deepEqual(scan.leads().map(l => l.company), w.companies.slice(0, 2))
  assert.equal(scan.report().discover?.shown, 2)
  assert.deepEqual(w.calls.filter(c => c.company).map(c => c.company), [0, 1, 2, 2, 3, 3, 4, 4].map(i => w.companies[i]))
  assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
})

test('#2326 a search of fewer companies than the outage count, every one reaped twice, is an outage too', async () => {
  const { scan, result, w } = await run({ companies: 2, onModel: call => { if (call.kind === 'buyer_research_turn') return timedOutTurn() } })
  assert.equal(result, 'failed')
  assert.equal(scan.row().error, 'research_interrupted')
  assert.equal(scan.leads().length, 0)
  assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company), [0, 0, 1, 1].map(i => w.companies[i]))
  assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
})

// #2326: the short questions asked beside a company's research, its qualify question and its fit-and-area question (sent as a
// research turn without being one), neither clear nor raise the outage count; only research turns do.
for (const [stage, label, settings] of [['buyer_qualify', 'qualify', { qualify: true }], ['buyer_fit', 'fit', { fit: true }]] as const) {
  test(`#2326 answered ${label} questions do not hide research turns that all time out`, async () => {
    const { scan, result, w } = await run({ onModel: call => {
      if (call.kind === 'buyer_qualify') return Response.json({ text: '{}' })
      if (call.kind === 'buyer_research_turn') return timedOutTurn()
    } }, settings)
    assert.equal(result, 'failed')
    assert.equal(scan.row().error, 'research_interrupted')
    assert.equal(scan.leads().length, 0)
    assert.equal(w.calls.filter(c => c.kind === stage).length, 3, 'each of the three companies researched had its question answered')
    assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company), [0, 0, 1, 1, 2, 2].map(i => w.companies[i]))
  })

  // A question the gateway stops twice goes unanswered, as a busy one does, and its company's research goes on. Here every such
  // question and two companies' research turns are stopped twice: counting the questions as well would reach three stalls in a row.
  test(`#2326 ${label} questions reaped twice neither stop the search nor count toward an outage`, async () => {
    const stalled = ['Buyer 1 Offices', 'Buyer 2 Offices']
    const { scan, result, w } = await run({ onModel: call => {
      if (call.kind === stage || (call.kind === 'buyer_research_turn' && stalled.includes(call.company ?? ''))) return timedOutTurn()
    } }, settings)
    assert.equal(result, 'done')
    assert.equal(scan.row().error, null)
    assert.deepEqual(scan.leads().map(l => l.company).sort(), [0, 3, 4, 5].map(i => w.companies[i]))
    assert.equal(w.calls.filter(c => c.kind === stage).length, 2 * w.companies.length, 'one retry each, never a third send')
    assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
  })
}

test('#2326 a research answer between reaped companies starts the outage count again', async () => {
  const stalled = ['Buyer 1 Offices', 'Buyer 2 Offices', 'Buyer 4 Offices', 'Buyer 5 Offices']
  const { scan, result, w } = await run({ onModel: call => { if (stalled.includes(call.company ?? '')) return timedOutTurn() } })
  assert.equal(result, 'done')
  assert.equal(scan.row().error, null)
  assert.deepEqual(scan.leads().map(l => l.company), [w.companies[0], w.companies[3]])
  assert.equal(w.calls.filter(c => c.company).length, 10)
})

for (const scenario of ['metered', 'other 504', 'wrong status', 'conflicting envelope', 'uncertain', 'cancelled', 'refused']) {
  test(`${scenario} never permits another private turn`, async () => {
    let observed!: Scan
    const { scan, result, w } = await run({ onModel: async call => {
      if (call.company !== 'Buyer 2 Offices') return
      if (scenario === 'other 504') return Response.json({ error: 'gateway_timeout' }, { status: 504 })
      if (scenario === 'wrong status') return Response.json({ error: 'codex_turn_timeout' }, { status: 502 })
      if (scenario === 'conflicting envelope') return Response.json({ error: 'codex_turn_timeout', refusal: true }, { status: 504 })
      if (scenario === 'uncertain') (await reserveScanSpend('render', () => 0.01))!.uncertain()
      if (scenario === 'cancelled') cancelJob(observed.db, observed.job.user_id, observed.id)
      if (scenario === 'refused') return Response.json({ error: 'codex_turn_timeout' }, { status: 429 })
      return timedOutTurn()
    } }, { metered: scenario === 'metered', onScan: active => { observed = active } })
    assert.equal(result, 'failed')
    assert.equal(scan.row().error, scenario === 'metered' || scenario === 'uncertain' ? 'accounting_uncertain'
      : scenario === 'cancelled' ? 'stopped_early' : scenario === 'refused' ? 'provider_rate_limited' : 'research_interrupted')
    assert.equal(w.calls.filter(c => c.company).length, 3)
    if (scenario === 'metered') assert.equal(scan.calls().at(-1)?.actual_usd, null)
  })
}

for (const stage of ['buyer_research_turn', 'buyer_qualify']) {
  test(`a 502 at ${stage} preserves verified leads and stops dispatch before the gateway refuses subsequent requests`, async () => {
    let questions = 0, after = 0
    const { result, scan, w } = await run({ onModel: call => {
      if (questions === 3) { after++; return Response.json({ error: 'rate_limited' }, { status: 429 }) }
      if (call.kind !== stage) return
      if (++questions === 3) return unavailable()
      if (stage === 'buyer_qualify') return Response.json({ text: '{}' })
    } }, { qualify: stage === 'buyer_qualify' })
    assert.equal(questions, 3)
    assert.equal(after, 0, 'no same-question retry, new company, or final comparison')
    assert.equal(result, 'failed')
    assert.equal(scan.row().error, 'research_interrupted')
    assert.equal(scan.row().candidates, 2)
    assert.equal(scan.report().stop?.code, 'research_interrupted')
    const discovery = scan.report().discover
    assert.deepEqual([discovery?.stop, discovery?.returned, discovery?.shown], ['error', 2, 2])
    assert.deepEqual(discovery?.cut_short, ['companies_unchecked'])
    assert.deepEqual(scan.leads().map(l => l.company), w.companies.slice(0, 2))
    assert.equal((await scan.shown()).lead_count, 2)
    assert.ok(scan.calls().length && scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
  })
}

test('an interrupted follow-up keeps only the verified company, once', async () => {
  const { scan, result, w } = await run({
    twoTurns: () => true,
    onModel: call => { if (call.turn === 2) return unavailable() },
  })
  assert.equal(result, 'failed')
  assert.equal(scan.row().error, 'research_interrupted')
  assert.deepEqual(scan.leads().map(l => l.company), w.companies.slice(0, 1))
  assert.equal(scan.report().discover?.shown, 1)
})

for (const metered of [true, false]) {
  test(`model health checks and requests have deadlines, a timeout ${metered ? 'keeps the uncertain cost in the ledger and can be tried again (#2124)' : 'interrupts the flat plan'}`, async () => {
    const { scan, result, signals, w } = await run({}, { stall: true, metered })
    assert.ok(signals.length && signals.every(Boolean), 'all health probes and model requests are bounded')
    assert.equal(result, 'failed')
    assert.equal(scan.row().error, metered ? 'accounting_uncertain' : 'research_interrupted')
    assert.equal(scan.report().discover?.shown, metered ? 0 : 2)
    assert.equal(w.calls.filter(c => c.kind === 'buyer_research_turn').length, 3)
    assert.equal(scan.calls().filter(c => c.actual_usd === null).length, metered ? 1 : 0)
    if (metered) assert.equal((await retrySearchBody(scan.db, scan.job.user_id, scan.id))?.query, 'bakery Oakville')
  })
}

for (const status of [401, 403, 429]) {
  test(`a ${status} refusal closes the remaining queue and is never an interruption`, async () => {
    const { scan, w } = await run({ onModel: call => {
      if (call.company === 'Buyer 2 Offices') return Response.json({ error: 'denied' }, { status })
    } })
    assert.equal(scan.row().error, status === 429 ? 'provider_rate_limited' : 'provider_rejected')
    assert.equal(scan.report().stop?.code, scan.row().error)
    assert.equal(w.calls.at(-1)?.company, 'Buyer 2 Offices')
    assert.equal(scan.report().discover?.shown, 0)
  })
}

test('a missing subscription capability stops the search before dispatch', async () => {
  const { scan, result, w } = await run({}, { healthAfterTwo: () => Response.json(CONTRACT) })
  assert.equal(result, 'failed')
  assert.equal(scan.row().error, 'source_error')
  assert.equal(scan.report().discover?.shown, 0)
  assert.equal(w.calls.at(-1)?.company, 'Buyer 1 Offices')
  assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
})

for (const sibling of ['verified', 'refused', 'uncertain']) {
  test(`a concurrent ${sibling} request settles after the outage without starting another`, async () => {
    let release!: () => void
    const both = new Promise<void>(resolve => { release = resolve })
    // #2608: a priced search completes its bootstrap company before fan-out. On the metered run Buyer 0 finishes,
    // then Buyer 1's request meets the outage beside Buyer 2; the barrier never blocks the bootstrap sample.
    const priced = sibling === 'uncertain'
    const { scan, result, w } = await run({ onModel: async call => {
      if (call.company === (priced ? 'Buyer 1 Offices' : 'Buyer 0 Offices')) { await both; return unavailable() }
      if (call.company === (priced ? 'Buyer 2 Offices' : 'Buyer 1 Offices')) {
        release()
        await new Promise(resolve => setTimeout(resolve, 20))
        if (sibling === 'refused') return Response.json({ error: 'denied' }, { status: 429 })
        if (sibling === 'uncertain') throw new TypeError('lost response')
      }
    } }, { parallel: 2, metered: sibling === 'uncertain' })
    assert.equal(result, 'failed')
    assert.equal(scan.row().error, sibling === 'refused' ? 'provider_rate_limited' : sibling === 'uncertain' ? 'accounting_uncertain' : 'research_interrupted')
    assert.equal(scan.report().discover?.shown, sibling === 'verified' ? 1 : 0)
    assert.equal(w.calls.filter(c => c.kind === 'buyer_research_turn').length, priced ? 3 : 2)
    assert.equal(scan.calls().filter(c => c.actual_usd === null).length, sibling === 'uncertain' ? 1 : 0)
  })
}

test('explicit retries keep the original leads visible and only research remaining companies', async () => {
  const { w, scan } = await run({ onModel: call => {
    if (call.turn === 1 && ['Buyer 2 Offices', 'Buyer 4 Offices'].includes(call.company ?? '')) return unavailable()
  } }, { retry: async scan => {
    const tenant = scan.job.user_id
    let previous = scan.id
    for (const expected of ['failed', 'done']) {
      const body = await retrySearchBody(scan.db, tenant, previous)
      assert.ok(body)
      const id = createQueryJob(scan.db, tenant, { query: body.query, offer: body.offer })
      scan.db.prepare('UPDATE scan_jobs SET operation_key = ? WHERE id = ?').run(`retry:${previous}:${randomUUID()}`, id)
      const job = claimKeyedJob(scan.db, id)
      assert.ok(job)
      assert.equal(await runJob(scan.db, job, scan.deps), expected)
      const rows = await listLeads(sqliteDb(scan.db), tenant, id)
      assert.equal(rows.length, 2)
      assert.ok(rows.every(l => l.name && l.evidence_excerpt && !l.review_reason))
      previous = id
    }
  } })
  const original = await listLeads(sqliteDb(scan.db), scan.job.user_id, scan.id)
  assert.deepEqual(original.map(l => l.company).sort(), w.companies.slice(0, 2))
  assert.deepEqual(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company),
    [0, 1, 2, 2, 3, 4, 4, 5].map(i => w.companies[i]))
})

for (const different of ['tenant', 'offer', 'missing offer']) {
  test(`an operation key alone cannot suppress results for a different ${different}`, async () => {
    await run({ companies: 3, onModel: call => {
      if (call.company === 'Buyer 2 Offices' && call.turn === 1) return unavailable()
    } }, { metered: true, retry: async scan => {
      assert.equal(scan.row().error, 'research_interrupted')
      const tenant = different === 'tenant' ? 'other' : scan.job.user_id
      if (different === 'tenant') saveKey(scan.db, tenant, 'anthropic', 'sk-ant-fixture', scan.deps.master!)
      const offer = different === 'offer' ? 'Coffee delivery' : different === 'missing offer' ? null : 'Office bakery catering'
      const id = createQueryJob(scan.db, tenant, { query: 'bakery Oakville', offer })
      scan.db.prepare('UPDATE scan_jobs SET operation_key = ? WHERE id = ?').run(`retry:${scan.id}:${randomUUID()}`, id)
      const job = claimKeyedJob(scan.db, id)
      assert.ok(job)
      assert.equal(await runJob(scan.db, job, scan.deps), 'done')
      assert.equal((await listLeads(sqliteDb(scan.db), tenant, id)).length, 3)
    } })
  })
}

test('a settled unreadable plan asks for clarification before any public search', async () => {
  const { scan, result, w } = await run({ onModel: call => {
    if (call.kind === 'buyer_company_plan') return Response.json({ response: JSON.stringify({ buyer_types: [], search_queries: [] }), usage: { input_tokens: 1, output_tokens: 1 } })
  } })
  assert.equal(result, 'failed')
  assert.equal(scan.row().error, 'buyer_intent_unresolved')
  const { readScanStatus } = await import('../lib/scan/status-read-service.ts')
  const status = await readScanStatus(sqliteDb(scan.db),scan.job.user_id,scan.id)
  assert.equal(status?.error, 'buyer_intent_unresolved')
  assert.equal(status?.query, scan.job.query)
  assert.equal(status?.outcome.next?.text, 'Edit search')
  assert.doesNotMatch(status?.outcome.label ?? '', /source|failed|buyer_intent_unresolved/i)
  assert.equal(w.classifiedUrls.size, 0)
  assert.equal(w.calls.filter(c => c.kind === 'buyer_company_plan').length, 2)
  assert.ok(w.calls.every(c => ['buyer_company_plan', 'buyer_venues'].includes(c.kind)))
})

for (const target of ['final leads', 'source report']) test(`#2124 an interrupted search stays terminal after a failed write to ${target}`, async t => {
  const { result, scan } = await run({ onModel: call => {
    if (call.company === 'Buyer 2 Offices') return unavailable()
  } }, { onScan: scan => {
    t.after(() => scan.db.close())
    // Permit the two streamed contacts, then reject the final publication.
    scan.db.exec(target === 'final leads'
      ? `CREATE TEMP TRIGGER reject_repeat BEFORE INSERT ON leads
           WHEN EXISTS (SELECT 1 FROM leads WHERE scan_job_id = NEW.scan_job_id AND dedup_key = NEW.dedup_key)
           BEGIN SELECT RAISE(ABORT, 'cannot save final leads'); END`
      : `CREATE TEMP TRIGGER reject_report BEFORE INSERT ON scan_source_runs
           BEGIN SELECT RAISE(ABORT, 'cannot write source report'); END`)
  } })
  assert.equal(result, 'failed')
  assert.equal(scan.row().status, 'failed')
  assert.equal(scan.row().error, 'discovery_save_failed')
  assert.equal((await scan.shown()).lead_count, 2)
  assert.ok(scan.calls().length && scan.calls().every(c => c.status === 'settled'))
  assert.ok(!claimKeyedJob(scan.db, scan.id))
  await assert.rejects(retrySearchBody(scan.db, scan.job.user_id, scan.id), /discovery_save_failed/)
})
