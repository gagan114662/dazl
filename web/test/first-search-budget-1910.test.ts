// #1910, production 2026-12-19 (release aa5edcd93): a new account's first, free search ended failed / spend_refused after 152
// seconds with nothing saved. Its ledger held 48 model questions, every one settled and none refused: each had set aside between
// US$0.085 and US$0.156 before it was sent and cost between US$0.002 and US$0.023 (US$0.4953 in all), several at a time, on a
// search set aside US$0.75 and so given US$0.60 to spend.
//
// What these tests hold:
//  - a search that runs out of room keeps what it has checked and ends finished and partial, never failed with nothing saved;
//  - the question the search's own budget refuses is a row on the ledger, with its reason;
//  - questions in flight at once never take the search past its budget, whatever each of them turns out to cost;
//  - what a question in flight sets aside is not counted as spent: the search waits for it to come back instead of stopping early;
//  - a search that ends inside its budget is exactly as it was.
import test from 'node:test'
import assert from 'node:assert/strict'
import { costing, gatewayEnv, scanOf, withEnv, world, type ModelCall, type Scan, type World } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { doneNotice } = await import('../lib/scan/done-notice.ts')
const { plainRun, SPEND_LIMIT } = await import('../lib/plain-problem.ts')
const { runStatus } = await import('../lib/run-status.ts')
const { recordTrialScanStep, trialStatus } = await import('../lib/scan/trial.ts')
const { settleTrialReservation, trialAllowanceLeft } = await import('../lib/billing/trial-budget.ts')
const { sqliteDb, sqliteTransaction } = await import('../lib/db/client.ts')

// The free search of production: US$0.75 set aside for it, of which the search may spend 80%, US$0.60.
const FREE = { DAZL_HERMES_SEARCH: '1', DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture-operator', DAZL_TRIAL_SCAN_RESERVE_USD: '0.75', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '5', DAZL_TRIAL_GLOBAL_DAILY_USD: '10', DAZL_SCAN_CAP_CAD: '5' }
const BUDGET_USD = 0.6, SET_ASIDE_USD = 0.75
const free = (db: Scan['db'], id: string) => { db.prepare("UPDATE scan_jobs SET funded_by = 'trial' WHERE id = ?").run(id) }
// What production's questions cost, in the order the ledger recorded the first of them, repeated: about a cent each (US$0.4953 over 48).
const PRODUCTION_USD = [0.0078, 0.0057, 0.0112, 0.0129, 0.0141, 0.0025, 0.0229, 0.0103]
const asProduction = (call: ModelCall) => costing(PRODUCTION_USD[call.n % PRODUCTION_USD.length])
const settledUsd = (scan: Scan) => scan.calls().filter(c => c.status === 'settled').reduce((sum, c) => sum + (c.actual_usd ?? 0), 0)

async function ran(w: World, settings: Record<string, string>, opts: { free?: boolean; pages?: (url: string) => string | null } = {}) {
  const real = globalThis.fetch
  globalThis.fetch = w.fetch
  try {
    return await withEnv(settings, async () => {
      const scan = await scanOf(w, opts.free ? 'acct-first-search' : 'acct-ordinary', opts.free ? free : undefined)
      const pages = opts.pages
      const deps = pages ? { ...scan.deps, fetchPage: async (url: string) => { const text = pages(url); return text === null ? { fail: 'error' as const } : { title: w.docs.find(d => d.url === url)?.title ?? '', text, retrievedAt: 0 } } } : scan.deps
      const result = await runJob(scan.db, scan.job, deps as typeof scan.deps)
      return { scan, result, row: scan.row(), report: scan.report(), shown: await scan.shown() }
    })
  } finally { globalThis.fetch = real }
}

test('production shape: a free first search whose budget refuses a question with no company confirmed ends finished and partial, with what it had checked saved', async () => {
  // Every company's page can be read but does not name the company, so no company is ever confirmed: each is researched, ends
  // unconfirmed and is one for the person's review. Then the budget refuses a question. Before the fix this was production's
  // result to the letter: failed, spend_refused, 48 questions all settled, none refused on the ledger, nothing saved.
  const w = world({ companies: 60, usage: asProduction })
  const r = await ran(w, FREE, { free: true, pages: () => 'A shared office in Oakville, with a kitchen and meeting rooms on two floors.' })
  assert.equal(r.result, 'done', 'never failed')
  assert.deepEqual([r.row.status, r.row.error], ['done', null])
  const researched = [...new Set(w.calls.filter(c => c.kind === 'buyer_research_turn' && c.turn === 3).map(c => c.company))].sort()
  assert.ok(researched.length >= 8, `${researched.length} companies were researched to the end before the limit`)
  // what it had checked is saved: every company whose research ended is a row for the person's review, none shown as checked
  assert.deepEqual(r.scan.leads().map(l => l.company), researched)
  assert.ok(r.scan.leads().every(l => l.review_reason), 'each is held for review, with its reason')
  assert.deepEqual([r.row.verified, r.row.needs_review, r.row.candidates], [0, researched.length, researched.length])
  // the true reason, on the report and in the words the person reads
  assert.deepEqual(r.report.stop, { code: 'budget_stopped', spend_refusal_reason: 'scan_spend_cap' })
  assert.equal(r.report.discover?.stop, 'end_turn')
  assert.match(String(r.report.discover?.note), new RegExp(`^The search stopped at its spending limit after checking ${researched.length} companies\\. \\d+ more it had found were not checked\\.`))
  assert.deepEqual(r.report.discover?.cut_short, ['spend_limit'])
  assert.equal(r.shown.outcome.kind, 'review_only')
  assert.match(r.shown.outcome.partial ?? '', /reached its spending limit, so it finished with the companies it had already checked/)
  assert.deepEqual(doneNotice(r.shown as never), { kind: 'partial', label: 'This result is partial', detail: r.shown.outcome.partial })
  assert.equal(r.shown.outcome.spend_limit, undefined)
  assert.notEqual(plainRun(runStatus(r.shown.outcome as never, r.shown.lead_count)).label, SPEND_LIMIT, 'never "contact us to raise it" for a search that ran')
  // the refused question is on the ledger, with its reason and what it would have set aside; nothing was sent for it
  const calls = r.scan.calls(), refused = calls.filter(c => c.status === 'refused')
  assert.ok(refused.length >= 1, 'the refusal is a row on the ledger')
  assert.ok(refused.length <= 2, `one row for each step of the search the limit refused (a company's research, the next group of pages), not one for every question: ${refused.length}`)
  for (const c of refused) assert.deepEqual([c.kind, c.reason, c.actual_usd, c.reserve_usd > 0.07], ['llm.anthropic', 'scan_spend_cap', null, true])
  assert.equal(r.row.refusals, 0, 'the ledger\'s own cap refused nothing: the count of its refusals is unchanged')
  assert.deepEqual(calls.filter(c => c.status !== 'refused' && c.status !== 'settled'), [], 'every question that was sent is settled')
  assert.equal(calls.filter(c => c.status === 'settled').length, w.calls.length, 'one settled row for each question the model was asked')
  // the money: never past the budget, and the search stopped less than one question short of it (a question sets aside about ten times what it costs)
  const spent = settledUsd(r.scan), largest = Math.max(...refused.map(c => c.reserve_usd))
  assert.ok(spent <= BUDGET_USD + 1e-9, `spent ${spent} of ${BUDGET_USD}`)
  assert.ok(spent > BUDGET_USD - largest, `stopped at ${spent}: less than one question (${largest}) short of ${BUDGET_USD}`)
  assert.ok(Math.abs(r.row.spent - spent) < 1e-9, 'nothing is left set aside on the ledger')
})

test('questions in flight at once never take a free search past its budget, even when each costs nearly all it set aside', async () => {
  // Six companies are researched at once and every answer costs ten cents of the eleven its question set aside. Counting only what
  // had already come back, six questions were sent at once with room for one: the search passed US$0.60 and the US$0.75 set aside for it.
  const w = world({ companies: 40, holdMs: 5, usage: call => call.kind === 'buyer_research_turn' ? costing(0.10) : costing(0.003) })
  const r = await ran(w, { ...FREE, DAZL_SEARCH_RESEARCH_PARALLEL: '6' }, { free: true })
  const spent = settledUsd(r.scan)
  assert.ok(spent <= BUDGET_USD + 1e-9, `spent ${spent}, over its budget of ${BUDGET_USD}`)
  assert.ok(spent <= SET_ASIDE_USD, `spent ${spent}, over the ${SET_ASIDE_USD} set aside`)
  assert.ok(spent > BUDGET_USD - 0.11 - 0.10, `spent ${spent}, well short of its budget`)
  assert.deepEqual(r.scan.calls().filter(c => c.status !== 'settled' && c.status !== 'refused'), [], 'nothing is left held')
  // it still ends finished, with the companies it confirmed
  assert.deepEqual([r.result, r.row.status, r.row.error], ['done', 'done', null])
  const confirmed = [...new Set(w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company))].sort()
  assert.deepEqual(r.scan.leads().map(l => l.company), confirmed)
  assert.equal(confirmed.length, 5, 'five companies at ten cents, after the plan and the first group: what US$0.60 pays for')
})

test('refused while room remained: what questions in flight set aside is not spent, so the search waits for an answer instead of stopping at half its budget', async () => {
  // An ordinary account whose ledger allows this search US$1.00, so the search may spend US$0.80. Six companies are researched at
  // once at production's costs: each question sets aside about eleven cents and costs about one. Before the fix the ledger, full
  // of what six questions had set aside, refused the next one (over_cap) with most of the budget unspent, and the search ended there.
  const w = world({ companies: 120, holdMs: 3, usage: asProduction })
  const r = await ran(w, { DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '6' })
  const calls = r.scan.calls(), refused = calls.filter(c => c.status === 'refused'), spent = settledUsd(r.scan)
  assert.ok(w.flight.peak >= 4, `${w.flight.peak} questions were out at once`)
  assert.deepEqual(refused.filter(c => c.reason !== 'scan_spend_cap'), [], 'the ledger never refused a question for what others had set aside')
  assert.ok(refused.length >= 1, 'it ended at its own budget')
  const largest = Math.max(...refused.map(c => c.reserve_usd))
  assert.ok(spent <= 0.8 + 1e-9, `spent ${spent}, over its budget of 0.80`)
  assert.ok(spent > 0.8 - largest, `stopped at ${spent}: less than one question (${largest}) short of 0.80`)
  assert.ok(r.row.spent <= 1 + 1e-9, 'the ledger stayed inside its cap')
  assert.deepEqual([r.result, r.row.status, r.row.error], ['done', 'done', null])
  assert.deepEqual(r.report.stop, { code: 'budget_stopped', spend_refusal_reason: 'scan_spend_cap' })
})

// Measured on the commit before this change (aa5edcd93) with the same fixture: what each of these searches asked, kept and spent.
for (const [name, parallel, turns] of [['one company at a time', '1', 0], ['three at a time, the default', '3', 0], ['six at a time, each needing two questions', '6', 2]] as const) {
  test(`a search that ends inside its budget is exactly as it was: ${name}`, async () => {
    const w = world({ companies: 8, holdMs: 2, twoTurns: () => turns === 2, usage: asProduction })
    const r = await ran(w, { ...FREE, DAZL_SEARCH_RESEARCH_PARALLEL: parallel }, { free: true })
    assert.deepEqual([r.result, r.row.status, r.row.error, r.row.verified, r.row.needs_review, r.row.candidates, r.row.refusals], ['done', 'done', null, 8, 0, 8, 0])
    assert.deepEqual(r.scan.leads().map(l => [l.company, l.review_reason]), w.companies.map(c => [c, null]))
    assert.equal(r.report.stop ?? null, null, 'no stop is recorded')
    assert.equal(r.report.discover?.note, 'Buyer research and source verification completed')
    assert.equal(r.report.discover?.cut_short, undefined)
    assert.equal(r.shown.outcome.partial, undefined)
    const kinds: Record<string, number> = {}
    for (const c of w.calls) kinds[c.kind] = (kinds[c.kind] ?? 0) + 1
    assert.deepEqual(kinds, { buyer_company_plan: 1, buyer_venues: 1, buyer_candidates: 2, buyer_research_turn: turns === 2 ? 16 : 8, buyer_same_places: 1 })
    const calls = r.scan.calls()
    assert.deepEqual(calls.map(c => [c.kind, c.status, c.reason]), w.calls.map(() => ['llm.anthropic', 'settled', null]), 'every question is one settled row, and there is no other row')
    const expected = w.calls.reduce((sum, c) => sum + asProduction(c).input_tokens * 3 / 1e6, 0)   // whole tokens at US$3 a million
    assert.ok(Math.abs(settledUsd(r.scan) - expected) < 1e-6 && Math.abs(r.row.spent - expected) < 1e-6, `spent ${settledUsd(r.scan)}, the sum of what each answer cost (${expected})`)
  })
}

// The free search is the operator's money. One that ends finished and partial with no lead saved is a search that ran: it counts
// what it really cost. The account's first such search is given back (once per account, ever: test/empty-search-giveback-1910.test.ts),
// so a new account whose first search finds nothing does not lose a free search; the next one uses a free search, so it cannot be
// started again and again for nothing. (Before #1910 it ended failed, and a failed search gives its place back and counts nothing.)
for (const [name, pages, kept] of [['every company it researched was dropped', () => null, 13], ['no company was researched at all', null, 0]] as const) {
  test(`a free search that ends finished and partial with no lead is given back once, at what it cost: ${name}`, async () => {
    const w = world({ companies: 60, usage: pages ? asProduction : call => call.kind === 'buyer_candidates' ? costing(0.59) : costing(0.003) })
    const real = globalThis.fetch
    globalThis.fetch = w.fetch
    try {
      await withEnv(FREE, async () => {
        const account = 'acct-first-search', day = Math.floor(Date.now() / 86400_000)
        const scan = await scanOf(w, account, (db, id) => {
          free(db, id)
          // as admission books it (lib/billing/trial-budget.ts admitTrialScan) and the scan route records it (lib/scan/trial.ts)
          db.prepare("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, kind) VALUES ('res-1', ?, ?, 0.75, ?, ?, 'scan')").run(account, id, day, Math.floor(Date.now() / 1000))
          sqliteTransaction(db, t => recordTrialScanStep(t, account, id, '203.0.113.7', Math.floor(Date.now() / 1000)))
        })
        const deps = pages ? { ...scan.deps, fetchPage: async () => ({ fail: 'error' as const }) } : scan.deps
        assert.equal(await runJob(scan.db, scan.job, deps as typeof scan.deps), 'done')
        const row = scan.row()
        assert.deepEqual([row.status, row.error, row.candidates, row.verified, row.needs_review], ['done', null, kept, 0, 0])
        assert.deepEqual(scan.leads(), [], 'no lead was saved')
        assert.deepEqual(scan.report().stop, { code: 'budget_stopped', spend_refusal_reason: 'scan_spend_cap' })
        // settled once, by the attempt that ran
        const reservations = scan.db.prepare('SELECT id, reserve_usd, settled_at, settled_attempt FROM trial_reservations WHERE job_id = ?').all(scan.id) as { id: string; reserve_usd: number; settled_at: number | null; settled_attempt: number | null }[]
        assert.equal(reservations.length, 1)
        assert.ok(reservations[0].settled_at !== null); assert.equal(reservations[0].settled_attempt, 1)
        // the account's first search with no lead: given back, by the settle itself
        const state = trialStatus(scan.db, account, '203.0.113.7')
        assert.equal(state.used, 0, 'the free search is given back')
        assert.equal((scan.db.prepare('SELECT count(*) AS n FROM trial_reservations WHERE tenant_id = ? AND given_back_at IS NOT NULL').get(account) as { n: number }).n, 1)
        // a second search that ends the same way is a used one: settled as this one was, with the account's give-back already taken
        scan.db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, attempts, funded_by) VALUES ('second', ?, 'b', 'i', 'l', 'done', 1, 'trial')").run(account)
        scan.db.prepare("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, kind) VALUES ('res-2', ?, 'second', 0.75, ?, ?, 'scan')").run(account, day, Math.floor(Date.now() / 1000))
        sqliteTransaction(scan.db, t => recordTrialScanStep(t, account, 'second', '203.0.113.7', Math.floor(Date.now() / 1000)))
        await settleTrialReservation(scan.db, 'second', 1)
        assert.equal(trialStatus(scan.db, account, '203.0.113.7').used, 1, 'the second one is not given back')
        scan.db.prepare("DELETE FROM trial_scans WHERE job_id = 'second'").run(); scan.db.prepare("DELETE FROM trial_reservations WHERE id = 'res-2'").run(); scan.db.prepare("DELETE FROM scan_jobs WHERE id = 'second'").run()
        // and the account is charged what the search really cost: not nothing, and not the whole US$0.75
        const spent = settledUsd(scan), left = await trialAllowanceLeft(sqliteDb(scan.db), account)
        assert.ok(left, 'the account has an allowance')
        assert.ok(spent > 0.3 && spent <= BUDGET_USD + 1e-9, `the search cost ${spent}`)
        assert.ok(Math.abs((left.total_usd - left.left_usd) - spent) < 1e-6, `the account is charged ${left.total_usd - left.left_usd} for a search that cost ${spent}`)
        // the job is over: nothing reruns it by itself (not pending, one attempt, nothing held)
        assert.equal(row.attempts, 1)
        assert.deepEqual(scan.calls().filter(c => c.status === 'reserved'), [])
      })
    } finally { globalThis.fetch = real }
  })
}
