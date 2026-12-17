// The hard per-scan spend cap through the real scan runner (lib/scan/runner.ts runJob -> lib/scan/spend-cap.ts), with the
// REAL Anthropic provider and TinyFish client over a stubbed fetch: every paid request is preceded by its durable
// reservation, and a scan whose cap is reached makes no further paid request and stops (budget_stopped), with the
// refusal recorded. Isolated in-memory DB, synthetic data, no network, no paid call.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateKeys, saveKey } from '../lib/llm/key-store.ts'
import { migrateScan, createQueryJob } from '../lib/scan/store.ts'
import { migratePlans } from '../lib/plans.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migrateEvents } from '../lib/events/store.ts'
import { resetTinyfishState } from '../lib/search/tinyfish.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import type { Provider } from '../lib/llm/provider.ts'
import { reserveScanSpend } from '../lib/scan/spend-cap.ts'
import { poolRows } from '../lib/llm/spend-pool.ts'
import { scanSpendCalls, scanSpendRow, HARD_CAP_USD, DEFAULT_CAP_CAD, MIN_FX_CAD_PER_USD } from '../lib/scan/spend-cap.ts'
// The cap an ordinary scan runs under when no cap is set (CAD 5 / 1.50). HARD_CAP_USD is now the ceiling no setting can pass
// (US$125), no longer the same number as this default, so the default is named on its own.
const DEFAULT_CAP_USD = DEFAULT_CAP_CAD / MIN_FX_CAD_PER_USD
import { isPlanPrompt, planReply, PLACE } from './helpers/request-plan-stub.ts'

const master = randomBytes(32)
process.env.DAZL_MASTER_KEY = master.toString('base64')
const KEY = 'sk-ant-test-AAAA'
const recent = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10)
const QUOTE = 'Harbor Freight Supply of Columbus Ohio is hiring a payroll specialist to manage biweekly payroll'
const ICP = { summary: 'Ohio SMBs hiring payroll', who: ['Controller'], industries: [], sizes: ['10-100 employees'], where: ['Ohio'], signals: ['payroll job'], exclude: [] }
const PAID = ['https://api.anthropic.com/v1/messages', 'https://api.search.tinyfish.ai', 'https://api.fetch.tinyfish.ai']
const isPaid = (u: string) => PAID.some(p => u === p || u.startsWith(`${p}?`) || (p !== PAID[0] && u.startsWith(p)))

const OHIO_PLAN = planReply([PLACE.ohio], { buyer_type: 'companies with 10 to 100 employees', signals: [{ kind: 'hiring', text: 'posted a payroll job', negated: false }] })   // SYNTHETIC (#1395)
async function run(env: Record<string, string | undefined>, usage: boolean | Record<string, unknown>, x: { tfFetchAnswer?: (u: string) => Response; tfAnswer?: (u: string) => Response; served?: string; setup?: (db: Database.Database) => void; beforeClaim?: (db: Database.Database) => void; runBudget?: string; modelAnswer?: () => Response; providers?: Record<'anthropic' | 'openai', Provider> } = {}) {
  resetTinyfishState()
  const db = new Database(':memory:')
  migrateScan(db); migrateKeys(db); migratePlans(db); migrateConnectors(db); migrateEvents(db); saveKey(db, 'A', 'anthropic', KEY, master)
  createQueryJob(db, 'A', { query: 'Find Ohio companies with 10 to 100 employees that recently posted a payroll job', icp: JSON.stringify(ICP), ...(x.runBudget ? { runBudget: x.runBudget } : {}) })
  x.beforeClaim?.(db)
  const job = claimKeyedJob(db)!
  x.setup?.(db)
  const lead = { company: 'Harbor Freight Supply', name: 'Pat Lee', signal: 'Hiring a payroll specialist', excerpt: QUOTE, source_url: 'https://jobs.example/hf', event_date: recent }
  const paid: { url: string; liveReservations: number; nonRefused: number }[] = []
  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const u = String(input)
    if (isPaid(u)) {
      const q = (s: string) => (db.prepare(`SELECT count(*) AS n FROM scan_spend_calls WHERE scan_job_id = ? AND ${s}`).get(job.id) as { n: number }).n
      paid.push({ url: u, liveReservations: q("status = 'reserved'"), nonRefused: q("status <> 'refused'") })
    }
    if (x.tfAnswer && u.startsWith('https://api.search.tinyfish.ai')) return x.tfAnswer(u)
    if (u.startsWith('https://api.search.tinyfish.ai')) return new Response(JSON.stringify({ results: [{ url: 'https://jobs.example/hf', title: 'Payroll specialist', snippet: QUOTE, date: recent }] }), { status: 200 })
    if (x.tfFetchAnswer && u.startsWith('https://api.fetch.tinyfish.ai')) return x.tfFetchAnswer(u)
    if (u.startsWith('https://api.fetch.tinyfish.ai')) return new Response(JSON.stringify({ results: [{ url: 'https://jobs.example/hf', title: 'Payroll specialist', text: `Posted ${recent}. ${QUOTE}. Apply now.` }] }), { status: 200 })
    if (u === 'https://api.anthropic.com/v1/messages/count_tokens') return new Response(JSON.stringify({ input_tokens: 400 }), { status: 200 }) // free token counter used by guarded runs
    if (u === 'https://api.anthropic.com/v1/messages' && x.modelAnswer) return x.modelAnswer()
    if (u === 'https://api.anthropic.com/v1/messages') {
      const b = JSON.parse(String(init?.body ?? '{}')) as { max_tokens: number; messages?: { content: unknown }[] }
      // #1395: the request plan reply is SYNTHETIC (the request writes one place, "Ohio")
      const prompt = b.messages?.[0]?.content
      const text = typeof prompt === 'string' && isPlanPrompt(prompt) ? OHIO_PLAN : b.max_tokens === 300 ? JSON.stringify(['small company hiring payroll specialist Ohio']) : JSON.stringify([lead])
      return new Response(JSON.stringify({ id: 'msg', model: x.served ?? 'claude-sonnet-4-5-20250929', content: [{ type: 'text', text }], ...(usage ? { usage: typeof usage === 'object' ? usage : { input_tokens: 400, output_tokens: 60 } } : {}) }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }) as unknown as typeof fetch
  const page = async () => ({ text: `Posted ${recent}. ${QUOTE}. Apply now.`, title: 'Payroll specialist', retrievedAt: 1_700_000_000 })
  const realFetch = globalThis.fetch
  const saved: Record<string, string | undefined> = {}
  const all = { TINYFISH_API_KEY: 'test-tinyfish-key', DAZL_ANTHROPIC_MODEL: undefined, ...env }
  for (const [k, v] of Object.entries(all)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v }
  globalThis.fetch = fetchImpl
  try {
    const r = await runJob(db, job, { master, fetchPage: page, fetchImpl, score: false, judge: null, ...(x.providers ? { providers: x.providers } : {}) })
    const row = db.prepare('SELECT status, error FROM scan_jobs WHERE id = ?').get(job.id) as { status: string; error: string | null }
    return { db, r, row, paid, calls: await scanSpendCalls(db, job.id, 'A'), ledger: (await scanSpendRow(db, job.id, 'A'))!,
      inOrder: db.prepare('SELECT kind, status, reason, reserve_usd FROM scan_spend_calls WHERE scan_job_id = ? ORDER BY rowid').all(job.id) as { kind: string; status: string; reason: string | null; reserve_usd: number }[] }
  } finally {
    globalThis.fetch = realFetch
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  }
}

test('runner: every paid request of an ordinary scan is preceded by its durable reservation, and the ledger stays under the cap', async () => {
  const x = await run({}, true)
  const models = x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages')
  assert.ok(models.length >= 2, `the scan made model calls (${models.length})`)
  assert.ok(x.paid.some(p => p.url.startsWith('https://api.search.tinyfish.ai')), 'and a TinyFish search')
  x.paid.forEach((p, i) => {
    assert.ok(p.liveReservations >= 1, `paid request ${i} (${p.url}) had its reservation in the store when it was sent`)
    assert.ok(p.nonRefused >= i + 1, `paid request ${i}: one reservation per request so far`)
  })
  assert.equal(x.calls.filter(c => c.status !== 'refused').length, x.paid.length, 'exactly one reservation per paid request')
  assert.ok(x.calls.every(c => c.status === 'settled'), 'each settled to the vendor-reported cost')
  assert.equal(x.ledger.spend_cap_refusals, 0)
  assert.ok(x.ledger.spend_cap_reserved_usd <= DEFAULT_CAP_USD, 'the ledger stays under the default cap')
  assert.ok(Math.abs(x.ledger.spend_cap_usd! - DEFAULT_CAP_USD) < 1e-9, 'an ordinary scan runs under CAD 5 / 1.50')
  assert.ok(DEFAULT_CAP_USD < HARD_CAP_USD, 'the default cap sits under the ceiling no setting can pass')
  assert.equal(x.row.status, 'done', 'an ordinary scan is not broken by the cap')
})

test('runner: a scan at its cap makes no further paid request, stops budget_stopped, and records the refusal', async () => {
  // Measure the first two model reservations of this fixture, then cap the scan between one and two of them.
  const probe = await run({}, false)
  const llm = probe.inOrder.filter(c => c.kind === 'llm.anthropic')
  assert.ok(llm.length >= 2)
  const capUsd = llm[0].reserve_usd + llm[1].reserve_usd / 2
  const x = await run({ DAZL_SCAN_CAP_CAD: (capUsd * 1.5).toFixed(9) }, false)
  assert.equal(x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages').length, 1, 'only the call that fit was sent')
  const refused = x.calls.filter(c => c.status === 'refused')
  assert.deepEqual(refused.map(c => [c.kind, c.reason]), [['llm.anthropic', 'over_cap']])
  assert.ok(x.ledger.spend_cap_reserved_usd <= capUsd + 1e-9, 'the cap held')
  assert.equal(x.ledger.spend_cap_refusals, 1)
  assert.deepEqual([x.r, x.row.status, x.row.error], ['failed', 'failed', 'budget_stopped'])
  // nothing paid after the refusal: it is the last ledger row, and every request had its own reservation
  assert.equal(x.inOrder.at(-1)!.status, 'refused')
  assert.equal(x.paid.length, x.calls.filter(c => c.status !== 'refused').length)
})

test('runner: a malformed cap setting refuses the first paid call; the scan stops without spending', async () => {
  const x = await run({ DAZL_SCAN_CAP_CAD: '5 CAD' }, true)
  assert.deepEqual(x.paid, [], 'no paid request at all')
  assert.ok(x.calls.length >= 1 && x.calls.every(c => c.status === 'refused' && c.reason === 'cap_config_invalid'))
  assert.deepEqual([x.row.status, x.row.error], ['failed', 'spend_config_invalid'], 'a malformed cap is a config stop, never a budget stop')
})

// #363 runner settle: a scan under an owner pool (or a run budget) used to keep every model call's WORST-CASE reservation even
// though the vendor reported what the call really used. Now the pool and the job's reservation move to the reported cost.
test('runner under an owner pool: model calls settle to the vendor-reported usage, not their worst case', async () => {
  const x = await run({ DAZL_RUN_MAX_USD_USERS: 'A:5', DAZL_OWNER_MONTH_MAX_USD_USERS: 'A:20' }, true)
  const models = x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages').length
  assert.ok(models >= 2, JSON.stringify({ r: x.r, row: x.row, paid: x.paid.map(p => p.url), calls: x.inOrder }))
  const perCall = (400 * 3 + 60 * 15) / 1e6 // reported usage 400 in / 60 out at 3 / 15 USD per M
  const pool = (await poolRows(x.db, 'A')).filter(r => r.period.startsWith('m:'))
  assert.equal(pool.length, 1)
  assert.ok(Math.abs(pool[0].reserved_usd - models * perCall) < 1e-6, `reserved ${pool[0].reserved_usd} = reported ${models * perCall}`)
  assert.ok(Math.abs(pool[0].reported_usd - models * perCall) < 1e-6, 'the reported total is recorded')
  assert.equal(pool[0].calls, models, 'one pool move per model call')
  assert.ok(!(await poolRows(x.db, 'A')).some(r => r.period.startsWith('p:')), 'no residual pending markers')
})

// #846/#847: an account with NO operator entry used to have no day or month cap at all (only the per-scan cap). Now the
// deployment defaults apply to it at the transport, in the scan cap's own transaction.
test('#846 #847 runner: a scan of an account with no operator entry reserves every model call on its default day and month caps, settled to the reported usage', async () => {
  const x = await run({ DAZL_RUN_MAX_USD_USERS: undefined, DAZL_OWNER_MONTH_MAX_USD_USERS: undefined, DAZL_OWNER_DAY_MAX_USD: undefined, DAZL_OWNER_MONTH_MAX_USD: undefined }, true)
  const models = x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages').length
  assert.ok(models >= 2, JSON.stringify({ r: x.r, row: x.row }))
  const perCall = (400 * 3 + 60 * 15) / 1e6
  const rows = (await poolRows(x.db, 'A')).map(r => [r.period.slice(0, 2), Math.round(r.reserved_usd * 1e9) / 1e9, Math.round(r.reported_usd * 1e9) / 1e9, r.calls])
  const want = Math.round(models * perCall * 1e9) / 1e9
  assert.deepEqual(rows, [['d:', want, want, models], ['m:', want, want, models]], 'one move per model call on each window: counted once, at the reported cost')
})

test('#846 runner: past the deployment day cap the first model request is never sent; the scan stops budget_stopped with owner_pool_limit recorded', async () => {
  const x = await run({ DAZL_RUN_MAX_USD_USERS: undefined, DAZL_OWNER_MONTH_MAX_USD_USERS: undefined, DAZL_OWNER_DAY_MAX_USD: '0.0001', DAZL_OWNER_MONTH_MAX_USD: undefined }, true)
  assert.equal(x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages').length, 0, 'no model request was sent')
  // the model call is refused first; the later steps of the attempt are refused too (#1167), in the same second, and the ledger orders by (created_at, id)
  assert.deepEqual(x.calls.filter(c => c.status === 'refused' && c.kind.startsWith('llm.')).map(c => [c.kind, c.reason]).slice(0, 1), [['llm.anthropic', 'owner_pool_limit']])
  assert.equal(x.row.error, 'budget_stopped')
  assert.deepEqual(await poolRows(x.db, 'A'), [], 'a refused reservation writes nothing')
})

test('#847 runner: past the deployment month cap the first model request is never sent', async () => {
  const x = await run({ DAZL_RUN_MAX_USD_USERS: undefined, DAZL_OWNER_MONTH_MAX_USD_USERS: undefined, DAZL_OWNER_DAY_MAX_USD: undefined, DAZL_OWNER_MONTH_MAX_USD: '0.0001' }, true)
  assert.equal(x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages').length, 0, 'no model request was sent')
  assert.equal(x.row.error, 'budget_stopped')
})

const OWNER = { DAZL_RUN_MAX_USD_USERS: 'A:5', DAZL_OWNER_MONTH_MAX_USD_USERS: 'A:20' }
const modelCalls = (x: Awaited<ReturnType<typeof run>>) => x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages').length
const rowOf = async (x: Awaited<ReturnType<typeof run>>, k: 'm:' | 'd:') => (await poolRows(x.db, 'A')).find(r => r.period.startsWith(k))!
const monthRow = (x: Awaited<ReturnType<typeof run>>) => rowOf(x, 'm:')

// Failure classes of the settle (review of 97988fd5). Stubbed vendor, no network, no paid call.
test('runner settle: a SERVED model with no price counts the rest of the window as spent and the scan stops visibly', async () => {
  const x = await run(OWNER, true, { served: 'claude-unlisted-9' })
  assert.equal(modelCalls(x), 1, 'no model call after the unpriced one')
  assert.equal(x.row.error, 'budget_stopped', 'visible stop, not a silent empty result')
  assert.equal((await rowOf(x, 'd:')).reserved_usd, 5, 'the shortest window (the day, limit 5) counts as fully spent')
  assert.equal((await monthRow(x)).reserved_usd, 0.00894, 'the longer window keeps only the call worst case')
})
test('runner settle: a response with NO usage keeps the worst-case reservation and later calls are refused (budget_stopped)', async () => {
  const x = await run(OWNER, false)
  assert.equal(modelCalls(x), 1)
  assert.equal(x.row.error, 'budget_stopped')
  const m = await monthRow(x)
  assert.ok(m.reserved_usd > 0.005, `worst case stays reserved (${m.reserved_usd})`)
  assert.equal(m.reported_usd, 0, 'nothing is claimed as reported')
})
test('runner settle: invalid usage is unknown cost, not zero', async () => {
  const x = await run(OWNER, { input_tokens: -5, output_tokens: 60 })
  assert.equal(modelCalls(x), 1)
  assert.equal(x.row.error, 'budget_stopped')
  assert.equal((await rowOf(x, 'd:')).reserved_usd, 5, 'unknown cost: the shortest window counts as spent')
})
test('runner settle: a settle that cannot be saved withholds the result, makes no further paid request, and the job does not finish as done', async () => {
  const x = await run(OWNER, true, { setup: db => db.exec("CREATE TRIGGER fail_settle BEFORE UPDATE ON tenant_spend_pools WHEN NEW.reported_usd <> OLD.reported_usd BEGIN SELECT RAISE(ABORT, 'simulated store failure'); END") })
  assert.equal(modelCalls(x), 1, 'exactly one vendor request')
  assert.equal(x.row.status, 'failed'); assert.equal(x.row.error, 'accounting_failed', 'its own status: not an empty search, not a generic budget stop')
  assert.ok((await monthRow(x)).reserved_usd > 0.005, 'the worst-case reservation stays counted')
})

test('runner settle: a LATER stage whose own handler swallows model errors still ends the job as accounting_failed (flag wrapper, not the stage, decides)', async () => {
  // The first call settles; every later settle fails. Whatever stage makes the second call, the job must not finish as done.
  const x = await run(OWNER, true, { setup: db => db.exec("CREATE TRIGGER fail_later_settle BEFORE UPDATE ON tenant_spend_pools WHEN NEW.reported_usd <> OLD.reported_usd AND OLD.reported_usd > 0 BEGIN SELECT RAISE(ABORT, 'simulated store failure'); END") })
  assert.ok(modelCalls(x) >= 2, `control: a second paid call was made (${modelCalls(x)}), so the failing settle was reached`)
  assert.equal(x.row.status, 'failed'); assert.equal(x.row.error, 'accounting_failed')
  assert.equal((x.db.prepare('SELECT count(*) AS n FROM leads').get() as { n: number }).n, 0, 'no leads saved from a run whose cost was not recorded')
})

test('runner (owner pool + job budget path): every model request is preceded by its durable maybe-sent row; a crash then fails closed with no second vendor request', async () => {
  const x = await run(OWNER, true, { runBudget: '1' })
  const model = x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages')
  assert.ok(model.length >= 1, 'control: the model was called under the pool and the job budget')
  assert.ok(model.every(p => p.liveReservations >= 1), 'a reserved scan_spend_calls row existed at the moment each model request was sent (pool-only path included)')
  // The crash: a second attempt-state with the real row shape left 'reserved' (what a death after the vendor answered leaves), claim stale.
  const real = x.db.prepare("SELECT kind, reserve_usd FROM scan_spend_calls WHERE kind = 'llm.anthropic' LIMIT 1").get() as { kind: string; reserve_usd: number }
  const id = createQueryJob(x.db, 'A', { query: 'crashed scan' })
  x.db.prepare("UPDATE scan_jobs SET status = 'running', attempts = 1, claimed_at = 1 WHERE id = ?").run(id)
  x.db.prepare("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, status, created_at) VALUES ('crash1', 'A', ?, 1, ?, ?, 'reserved', 1)").run(id, real.kind, real.reserve_usd)
  const { reapStaleJobs } = await import('../lib/scan/store.ts')
  reapStaleJobs(x.db)
  assert.deepEqual(x.db.prepare('SELECT status, error FROM scan_jobs WHERE id = ?').get(id), { status: 'failed', error: 'accounting_uncertain' })
})

// Crash/timeout class (#363): a request that may have been billed is never re-run automatically; a vendor-declined one keeps the ordinary retry.
const answers: [string, () => Response, string, string | null][] = [
  ['timeout after send (connection dropped)', () => { throw new TypeError('socket hang up') }, 'failed', 'accounting_uncertain'],
  ['5xx (may have been processed)', () => new Response('{}', { status: 503 }), 'failed', 'accounting_uncertain'],
  ['200 with an unreadable body (answered, so billed)', () => new Response('not json', { status: 200 }), 'failed', 'accounting_uncertain'],
  ['402 billing error (not in the reviewed rejection list)', () => new Response('{}', { status: 402 }), 'failed', 'accounting_uncertain'],
  ['409 conflict (unlisted 4xx)', () => new Response('{}', { status: 409 }), 'failed', 'accounting_uncertain'],
  ['408 (unlisted 4xx)', () => new Response('{}', { status: 408 }), 'failed', 'accounting_uncertain'],
  ['429 (documented rejection)', () => new Response('{}', { status: 429 }), 'failed', 'provider_rate_limited'],
  ['400 (documented rejection)', () => new Response('{}', { status: 400 }), 'failed', 'provider_rejected'],
]
for (const [name, ans, status, error] of answers) {
  test(`runner failure class: ${name} -> ${status}/${error}, exactly one model request, never retried`, async () => {
    const x = await run(OWNER, true, { modelAnswer: ans })
    assert.equal(modelCalls(x), 1, 'no second vendor request in this attempt')
    assert.equal(x.row.status, status); assert.equal(x.row.error, error)
    const reserved = x.db.prepare("SELECT count(*) AS n FROM scan_spend_calls WHERE status = 'reserved'").get() as { n: number }
    // a documented rejection is counted (kept) and never claimed uncharged; only a maybe-billed call stays reserved
    assert.equal(reserved.n, error === 'accounting_uncertain' ? 1 : 0)
  })
}

// The swallowing case (#363 review): 12 search hits are fetched in two batches. Batch 1 answers, batch 2 fails (timeout / 5xx / documented rejection); tfFetchMany
// swallows that and the stage carries on with the first pages, which would then pay for a MODEL extraction. With the central attempt flag nothing is paid after
// the failed batch and the scan never ends done.
let searchN = 0 // each search answers 10 hits on new hosts (a search returns at most 10), so the pages to fetch exceed one batch of 10
const twelveHits = () => new Response(JSON.stringify({ results: Array.from({ length: 10 }, (_, i) => ({ url: `https://host${searchN * 10 + i}.example/hf`, title: 'Payroll specialist', snippet: QUOTE, date: recent })) }), { status: 200 })
const answerSearch = () => { const r = twelveHits(); searchN++; return r }
const fetchFailures: [string, () => Response, string][] = [
  ['timeout', () => { throw new TypeError('socket hang up') }, 'accounting_uncertain'],
  ['503', () => new Response('{}', { status: 503 }), 'accounting_uncertain'],
  ['429', () => new Response('{}', { status: 429 }), 'provider_rate_limited'],
  ['403', () => new Response('{}', { status: 403 }), 'provider_rejected'],
]
for (const [name, ans, code] of fetchFailures) {
  test(`runner in-attempt stop: the 2nd TinyFish fetch batch ${name} (swallowed by the fetch loop) stops every later paid request; job failed/${code}, never done`, async () => {
    let batch = 0; searchN = 0
    // A PRICED fetch keeps the fail-closed rule; a free one is covered by tinyfish-free-failure.test.ts (owner-approved 2026-11-11).
    const x = await run({ ...OWNER, ...(code === 'accounting_uncertain' ? { DAZL_SCAN_PRICE_TINYFISH_FETCH_USD: '0.001' } : {}) }, true, { tfAnswer: answerSearch, tfFetchAnswer: () => (++batch === 1 ? new Response(JSON.stringify({ results: Array.from({ length: 10 }, (_, i) => ({ url: `https://host${i}.example/hf`, title: 'Payroll specialist', text: `Posted ${recent}. ${QUOTE}. Apply now.` })) }), { status: 200 }) : ans()) })
    const fetches = x.paid.filter(p => p.url.startsWith('https://api.fetch.tinyfish.ai'))
    assert.equal(fetches.length, 2, 'positive control: batch 1 answered and batch 2 was attempted')
    const last = x.paid.map(p => p.url).lastIndexOf(fetches[1]!.url)
    assert.equal(x.paid.slice(last + 1).length, 0, 'zero paid requests of any vendor (model included) after the failed batch')
    assert.deepEqual([x.row.status, x.row.error], ['failed', code])
  })
}

// The incident (staging trial-cap test, scan 3): a FREE ($0) TinyFish fetch failed in the 2nd batch and the whole scan died accounting_uncertain.
// Now one failed page: no maybe-billed or rejected mark, nothing left reserved, and the scan carries on (a model request still follows).
for (const [name, ans] of [['timeout', () => { throw new TypeError('socket hang up') }], ['503', () => new Response('{}', { status: 503 })]] as [string, () => Response][]) {
  test(`runner, FREE TinyFish: the 2nd fetch batch ${name} is one failed page, the scan is not killed`, async () => {
    let batch = 0; searchN = 0
    const x = await run(OWNER, true, { tfAnswer: answerSearch, tfFetchAnswer: () => (++batch === 1 ? new Response(JSON.stringify({ results: Array.from({ length: 10 }, (_, i) => ({ url: `https://host${i}.example/hf`, title: 'Payroll specialist', text: `Posted ${recent}. ${QUOTE}. Apply now.` })) }), { status: 200 }) : ans()) })
    const fetches = x.paid.filter(p => p.url.startsWith('https://api.fetch.tinyfish.ai'))
    assert.equal(fetches.length, 2, 'positive control: batch 1 answered and batch 2 was attempted')
    assert.ok(!['accounting_uncertain', 'provider_rejected'].includes(x.row.error ?? ''), `error ${x.row.error}`)
    assert.equal(x.inOrder.filter(r => r.status === 'reserved').length, 0, 'no row left reserved')
    const last = x.paid.map(p => p.url).lastIndexOf(fetches[1]!.url)
    assert.ok(x.paid.slice(last + 1).some(p => p.url === 'https://api.anthropic.com/v1/messages'), 'a model request still ran after the failed free batch')
  })
}

test('runner failure class: an unclassified (non-ProviderError) exception after a paid request was reserved ends accounting_uncertain, one request, never retried', async () => {
  let calls = 0
  const boom: Provider = {
    research: async () => { throw new Error('unused') }, configuredModel: () => 'claude-sonnet-4-5',
    complete: async () => { calls++; await reserveScanSpend('llm.anthropic', () => 0.01); throw new TypeError('bug after the vendor answered') },
  }
  const x = await run(OWNER, true, { providers: { anthropic: boom, openai: boom } })
  assert.equal(calls, 1, 'one request, no second attempt')
  assert.deepEqual([x.row.status, x.row.error], ['failed', 'accounting_uncertain'])
})

// Pricing coverage (review of 97988fd5): the default Anthropic model is priced; anything else the runner could be
// configured with is NOT assumed priced - it is refused at reservation (visible stop), never settled as free.
test('pricing table: configured defaults and overrides', async () => {
  const { anthropicProvider, openaiProvider } = await import('../lib/llm/provider.ts')
  const { priceOf, callCostUsd, SpendRefused } = await import('../lib/llm/spend-guard.ts')
  const saved = { a: process.env.DAZL_ANTHROPIC_MODEL, o: process.env.DAZL_OPENAI_MODEL }
  try {
    delete process.env.DAZL_ANTHROPIC_MODEL; delete process.env.DAZL_OPENAI_MODEL
    assert.ok(priceOf(anthropicProvider.configuredModel!()), 'the default Anthropic model is priced')
    assert.equal(priceOf(openaiProvider.configuredModel!()), null, 'the default OpenAI model has no price in the table')
    assert.throws(() => callCostUsd(openaiProvider.configuredModel!(), 1000, 100), (e: unknown) => e instanceof SpendRefused && e.reason === 'model_unpriced')
    process.env.DAZL_ANTHROPIC_MODEL = 'some-arbitrary-override'
    assert.equal(priceOf(anthropicProvider.configuredModel!()), null, 'an arbitrary env override is not treated as priced')
    assert.throws(() => callCostUsd(anthropicProvider.configuredModel!(), 1000, 100), (e: unknown) => e instanceof SpendRefused && e.reason === 'model_unpriced')
  } finally {
    if (saved.a === undefined) delete process.env.DAZL_ANTHROPIC_MODEL; else process.env.DAZL_ANTHROPIC_MODEL = saved.a
    if (saved.o === undefined) delete process.env.DAZL_OPENAI_MODEL; else process.env.DAZL_OPENAI_MODEL = saved.o
  }
})

test('runner settle: the job run-budget guard leg settles to the reported usage too (saved on the job row)', async () => {
  const x = await run({}, true, { runBudget: JSON.stringify({ max_usd: 1 }) })
  const models = modelCalls(x)
  assert.ok(models >= 2, JSON.stringify(x.row))
  const job = x.db.prepare('SELECT spend_reserved_usd AS s FROM scan_jobs').get() as { s: number }
  assert.ok(Math.abs(job.s - models * ((400 * 3 + 60 * 15) / 1e6)) < 1e-6, `job reservation ${job.s} = reported usage of ${models} calls`)
})
test('runner settle: a crash after the vendor answered leaves its reservation counted; a later attempt only adds, nothing is released', async () => {
  // The runner writes no pending marker (PooledGuard without trackPending), so there is nothing to clear: the unsettled worst case stays in both windows.
  const x = await run(OWNER, true, { setup: db => db.exec("INSERT INTO tenant_spend_pools (tenant_id, period, reserved_usd, reported_usd, calls, updated_at) VALUES ('A', 'd:' || strftime('%Y-%m-%d','now'), 0.5, 0, 1, strftime('%s','now')), ('A', 'm:' || strftime('%Y-%m','now'), 0.5, 0, 1, strftime('%s','now'))") })
  const m = await monthRow(x), d = await rowOf(x, 'd:')
  const own = modelCalls(x) * ((400 * 3 + 60 * 15) / 1e6)
  assert.ok(Math.abs(m.reserved_usd - (0.5 + own)) < 1e-6 && Math.abs(d.reserved_usd - (0.5 + own)) < 1e-6, `earlier unsettled 0.5 kept + this run's ${own}`)
})

// Boundary (#363 reviewer): attempt 1 crashed after its vendor answer, so its worst-case reservation stays counted. Attempt 2 over the
// same scan must be refused when cap - reserved is below its next worst case (0.00894 per model call), and allowed when it is not.
const seedReserved = (usd: number) => (db: Database.Database) => db.exec(`INSERT INTO tenant_spend_pools (tenant_id, period, reserved_usd, reported_usd, calls, updated_at) VALUES ('A', 'd:' || strftime('%Y-%m-%d','now'), ${usd}, 0, 1, strftime('%s','now')), ('A', 'm:' || strftime('%Y-%m','now'), ${usd}, 0, 1, strftime('%s','now'))`)
test('runner boundary: attempt 2 is refused when cap minus the unsettled earlier reservation is below its next worst case', async () => {
  const room = await run({ ...OWNER, DAZL_RUN_MAX_USD_USERS: 'A:5' }, true, { setup: seedReserved(4.98) }) // 0.02 left > 0.00894: control, must run
  assert.ok(modelCalls(room) >= 1, 'control: with room for one call the model call is made (the refusal below is not vacuous)')
  const tight = await run(OWNER, true, { setup: seedReserved(4.995) }) // 0.005 left < 0.00894
  assert.equal(modelCalls(tight), 0, 'no model request when the remaining room is below the worst case')
  assert.equal(tight.row.error, 'budget_stopped')
  assert.ok((await rowOf(tight, 'd:')).reserved_usd <= 5, 'the window never exceeds its limit')
})

test('settleAll: a second settle and a retry with different amounts are refused (idempotent)', async () => {
  const { SpendGuard, reserveAllUsd, settleAll } = await import('../lib/llm/spend-guard.ts')
  const g = new SpendGuard(10)
  const r = await reserveAllUsd([g], 2)
  await settleAll([g], -1, 1, r)
  assert.equal(g.reservedUsd, 1)
  await assert.rejects(settleAll([g], -1, 1, r), /already settled/)
  assert.equal(g.reservedUsd, 1, 'moved once')
  const r2 = await reserveAllUsd([g], 2)
  r2.settlement = { deltaUsd: -1, reportedUsd: 1 }
  await assert.rejects(settleAll([g], -2, 0, r2), /different amounts/)
})

// #1168 (the real run for #1154, job b51c4104e46070941c974229): the account day cap refused the profile and query-writing model
// calls (owner_pool_limit), the run went on with the request's own words, then the search failed. The page said "A source this run
// depends on failed ... This was not a budget stop". The limit refused first, so the limit stop is what the run ends with.
test('#1168 runner: the account cap refuses the model calls, then the search fails: the scan ends as the limit stop (owner_pool_limit), not source_error', async () => {
  const x = await run({ DAZL_RUN_MAX_USD_USERS: undefined, DAZL_OWNER_MONTH_MAX_USD_USERS: undefined, DAZL_OWNER_DAY_MAX_USD: '0.0001', DAZL_OWNER_MONTH_MAX_USD: undefined }, true, { tfAnswer: () => new Response('down', { status: 500 }) })
  assert.equal(x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages').length, 0, 'no model request was sent')
  assert.ok(x.calls.some(c => c.status === 'refused' && c.kind === 'llm.anthropic' && c.reason === 'owner_pool_limit'), JSON.stringify(x.calls))
  assert.deepEqual([x.row.status, x.row.error], ['failed', 'budget_stopped'], 'the limit stop, not the later source failure')
  // #1168 item 1: calls refused before sending are not recorded as model requests
  const has = x.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'scan_model_calls'").get()
  const recorded = has ? (x.db.prepare('SELECT count(*) AS n FROM scan_model_calls').get() as { n: number }).n : 0
  assert.equal(recorded, 0, 'no model call is recorded as made')
})

// #1167 (owner decision, review of #1172 at b8eef37e): an account at its day or month cap sends NOTHING. The reviewer's probe on
// b8eef37e, and dazl.ai jobs 6f8f98c6feb6f40cc78b9c07 / 35f5e4ee080d0cce5d02d605, showed a scan at the cap still running its
// searches and fetches (3 + 1 here, 2 + 2 on prod) although every model call was refused. These count every request the real runner
// sends to the model, the search and the fetch endpoints.
import { migrateSpendPools, periodOf } from '../lib/llm/spend-pool.ts'
const NO_CAPS = { DAZL_RUN_MAX_USD_USERS: undefined, DAZL_OWNER_MONTH_MAX_USD_USERS: undefined, DAZL_OWNER_DAY_MAX_USD: undefined, DAZL_OWNER_MONTH_MAX_USD: undefined }
const sentTo = (x: Awaited<ReturnType<typeof run>>) => ({
  model: x.paid.filter(p => p.url === 'https://api.anthropic.com/v1/messages').length,
  search: x.paid.filter(p => p.url.startsWith('https://api.search.tinyfish.ai')).length,
  fetch: x.paid.filter(p => p.url.startsWith('https://api.fetch.tinyfish.ai')).length,
})
// a window of account A already holding `usd` (as earlier scans of the day / month left it)
const filled = (w: 'day' | 'month', usd: number) => (db: Database.Database) => {
  migrateSpendPools(db)
  db.prepare('INSERT INTO tenant_spend_pools (tenant_id, period, reserved_usd, reported_usd, calls, updated_at) VALUES (?, ?, ?, ?, 1, ?)').run('A', periodOf(w, Math.floor(Date.now() / 1000)), usd, usd, Math.floor(Date.now() / 1000))
}
const NOTHING = { model: 0, search: 0, fetch: 0 }

test('#1167 control: under the caps the scan still searches, fetches and calls the model', async () => {
  const s = sentTo(await run(NO_CAPS, true))
  assert.ok(s.model >= 2 && s.search >= 1 && s.fetch >= 1, JSON.stringify(s))
})
for (const [name, env, setup] of [
  ['a low day cap', { ...NO_CAPS, DAZL_OWNER_DAY_MAX_USD: '0.0001' }, undefined],
  ['a low month cap', { ...NO_CAPS, DAZL_OWNER_MONTH_MAX_USD: '0.0001' }, undefined],
  ['the day window already at the default $10', NO_CAPS, filled('day', 10)],
  ['the month window already at the default $100', NO_CAPS, filled('month', 100)],
  ['the day window a fraction under its cap, so only the model call does not fit', { ...NO_CAPS, DAZL_OWNER_DAY_MAX_USD: '1' }, filled('day', 0.9999)],
  ['a named account at its own day cap', { ...NO_CAPS, DAZL_RUN_MAX_USD_USERS: 'A:0.0001' }, undefined],
  ['a named account whose month window is already full', { ...NO_CAPS, DAZL_RUN_MAX_USD_USERS: 'A:5', DAZL_OWNER_MONTH_MAX_USD_USERS: 'A:20' }, filled('month', 20)],
] as const) {
  test(`#1167 at the account cap the scan sends nothing - ${name}: 0 model, 0 search, 0 fetch; it ends as the account-limit stop`, async () => {
    const x = await run(env, true, setup ? { setup } : {})
    assert.deepEqual(sentTo(x), NOTHING, JSON.stringify(x.calls.map(c => [c.kind, c.status, c.reason])))
    assert.deepEqual([x.row.status, x.row.error], ['failed', 'budget_stopped'])
    assert.ok(x.calls.some(c => c.status === 'refused' && c.reason === 'owner_pool_limit'), 'the account-limit refusal is in the ledger (a named account too)')
  })
}

// review finding 3: the two #1168 fixes did not reach a NAMED account (its guard refuses before the ledger): cap then search failure
// ended source_error, and the cost line said "Actual model cost was not recorded".
test('#1168 named account: at its cap, with search down, the scan ends as the limit stop and the cost line says no model call was made', async () => {
  const { readRefusedModelCalls } = await import('../lib/scan/status-reads.ts'); const { sqliteDb } = await import('../lib/db/client.ts'); const { compareActual } = await import('../lib/scan/price-estimate.ts')
  const x = await run({ ...NO_CAPS, DAZL_RUN_MAX_USD_USERS: 'A:0.0001' }, true, { tfAnswer: () => new Response('down', { status: 500 }) })
  assert.deepEqual(sentTo(x), NOTHING)
  assert.deepEqual([x.row.status, x.row.error], ['failed', 'budget_stopped'], 'not source_error')
  const jobId = (x.db.prepare('SELECT id FROM scan_jobs').get() as { id: string }).id
  const refused = await readRefusedModelCalls(sqliteDb(x.db), 'A', jobId)
  assert.ok(refused !== null && refused >= 1, `the refusal is counted: ${refused}`)
  const est = { total: { min: 0.09, max: 0.81 }, rows: [{ id: 'm', kind: 'model', label: 'model', usd: { min: 0.09, max: 0.81 } }] } as unknown as Parameters<typeof compareActual>[0]
  assert.match(compareActual(est, { inputTokens: null, outputTokens: null, tokensComplete: false, searches: 0, reservedUsd: 0, requests: 0, refusedBeforeSending: refused }).summary, /^No model call was made: \d+ (was|were) refused by a spending limit before sending, so the model cost is \$0\./)
})

// review finding 4: the cap hit between the first and the second model call, with model-usage recording off: one call WAS sent.
test('#1168 a model call that was sent is never reported as "no model call was made" (cap between call 1 and 2, DAZL_MODEL_USAGE=0)', async () => {
  const { readRefusedModelCalls } = await import('../lib/scan/status-reads.ts'); const { sqliteDb } = await import('../lib/db/client.ts')
  // the first model call reserves about 0.0116; a day cap just above it admits one call and refuses the next
  const x = await run({ ...NO_CAPS, DAZL_OWNER_DAY_MAX_USD: '0.0125', DAZL_MODEL_USAGE: '0' }, false)
  const s = sentTo(x)
  assert.equal(s.model, 1, JSON.stringify({ s, calls: x.calls.map(c => [c.kind, c.status, c.reason, c.reserve_usd]) }))
  assert.ok(x.calls.some(c => c.kind === 'llm.anthropic' && c.status === 'refused' && c.reason === 'owner_pool_limit'))
  const jobId = (x.db.prepare('SELECT id FROM scan_jobs').get() as { id: string }).id
  assert.equal(await readRefusedModelCalls(sqliteDb(x.db), 'A', jobId), null, 'a sent call: the line keeps its unknown-cost wording')
})

// review finding 2: a trial scan stopped at the account cap gives its free-scan attempt back (nothing was spent). That is only
// right when such a scan costs dazl nothing: N of them must send no search and no fetch at all.
test('#1167 trial: three free-trial scans refused at the account cap send 0 model, 0 search and 0 fetch requests in total, and charge the trial nothing', async () => {
  const trialEnv = { ...NO_CAPS, DAZL_OWNER_DAY_MAX_USD: '0.0001', DAZL_TRIAL_ANTHROPIC_KEY: KEY, DAZL_TRIAL_SCAN_RESERVE_USD: '3', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '5', DAZL_TRIAL_GLOBAL_DAILY_USD: '50', DAZL_TRIAL_TINYFISH_SEARCH_USD: '0', DAZL_TRIAL_TINYFISH_FETCH_USD: '0' }
  const total = { model: 0, search: 0, fetch: 0 }
  for (let i = 0; i < 3; i++) {
    // funded by the trial BEFORE the runner claims it, so the runner itself takes the trial path (its guard, its settlement)
    const x = await run(trialEnv, true, { beforeClaim: db => { db.prepare("UPDATE scan_jobs SET funded_by = 'trial'").run(); db.prepare('DELETE FROM tenant_llm_keys').run() } })
    const s = sentTo(x); total.model += s.model; total.search += s.search; total.fetch += s.fetch
    const row = x.db.prepare('SELECT funded_by, status, error, spend_reserved_usd FROM scan_jobs').get() as { funded_by: string; status: string; error: string; spend_reserved_usd: number | null }
    assert.deepEqual([row.funded_by, row.status, row.error, row.spend_reserved_usd ?? 0], ['trial', 'failed', 'budget_stopped', 0], `scan ${i + 1}`)
  }
  assert.deepEqual(total, NOTHING)
})
