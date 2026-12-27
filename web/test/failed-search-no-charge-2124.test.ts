// #2124 (with #1727 and #1862): a search that died partway with no leads told the person it was "counted as billed" and "counted
// against your limits", and its Try again was refused ("uncertain charge"), so they saw nothing and were told they paid. Owner rule
// 2026-12-12 (test/failed-search-not-charged.test.ts): a search that failed is never charged to the person. dazl's own ledger still
// keeps a lost step at its reserve; that is dazl's cost and its own protection, never the person's charge.
// Shapes from two production failures: a paid-plan search whose five research answers in flight were lost when the research
// service stopped (earlier model calls settled, five unresolved reservations, no lead), and a free search whose only web-search
// reservation ($0.75) was still held when it stopped 16 seconds in (its free-search reservation settled at the failure).
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { CONTRACT, gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { createJob } from '../lib/scan/store-db.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { historyJobs } from '../lib/scan/history-jobs.ts'
import { scanOutcome, type ScanRecord } from '../lib/scan/scan-outcome.ts'
import { runStatusOf, campaignStatus } from '../lib/run-status.ts'
import { plainRun, plainCampaign, SEARCH_PROBLEM } from '../lib/plain-problem.ts'
import { journey } from '../lib/journey.ts'
import { interruptedSearch } from '../app/app/leads/search-recovery.ts'

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { retrySearchBody } = await import('../lib/scan/retry-same-search.ts')

const BILLED = /counted as billed|against your limits|charged again|uncertain charge|\$0\.\d/i
const TRY_AGAIN = { text: 'Try again', href: '/app/leads', rerun: true }
const home = (j: object) => journey({ profile: { sells: 'bread', website: '', buyer: null }, jobs: [j], leads: null, drafts: null } as never)
const listed = (j: ScanRecord) => plainCampaign(campaignStatus({ id: j.id, next: { label: 'x', href: '/y' } }, j))

test('#2124 #1727 a real search whose research answers in flight are all lost saves nothing, is not charged to the person, and can be run again from every screen', async t => {
  // #2608: metered admission completes one bootstrap company before fan-out. Its priced answer rules it out as a buyer,
  // so no lead is saved; the next five companies then lose their research answers in flight, preserving this outage scenario.
  const lostCompanies = new Set<string>()
  let allLost!: () => void
  const fiveInFlight = new Promise<void>(resolve => { allLost = resolve })
  const w = world({ companies: 6, holdMs: 20, onModel: async call => {
    if (call.kind !== 'buyer_research_turn') return
    if (call.company === 'Buyer 0 Offices') return Response.json({
      text: JSON.stringify({ action: 'finish', record: { competitive_relation: 'not_buyer', status: 'not_publicly_found' } }),
      model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    })
    lostCompanies.add(call.company!)
    if (lostCompanies.size === 5) allLost()
    await fiveInFlight
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket reset after dispatch'), { code: 'ECONNRESET' }) })
  } })
  const previous = globalThis.fetch
  t.after(() => { globalThis.fetch = previous })
  globalThis.fetch = async (input, init) => new URL(String(input)).pathname === '/health' ? Response.json(CONTRACT) : w.fetch(input, init)
  await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '5', SITECRAWL_ENABLED: '0' }, async () => {
    const scan = await scanOf(w)
    assert.equal(await runJob(scan.db, scan.job, scan.deps), 'failed')
    assert.deepEqual([scan.row().error, scan.leads().length], ['accounting_uncertain', 0])
    const calls = scan.calls(), held = calls.filter(c => c.actual_usd === null)
    assert.ok(calls.filter(c => c.status === 'settled').length > 0)
    assert.ok(calls.filter(c => c.status === 'settled').every(c => c.actual_usd === 0), '#2726: completed subscription answers do not reduce the cash budget')
    assert.equal(lostCompanies.size, 5, 'five distinct companies reached the concurrent outage')
    assert.equal(held.length, 5, 'five research answers were in flight and lost')
    for (const call of held) {
      assert.deepEqual([call.status, call.reason], ['reserved', 'maybe_billed'], '#2726: the lost replies stay unresolved after the worker finishes')
      assert.ok(call.reserve_usd > 0)
    }
    assert.equal(scan.row().spent.toFixed(6), held.reduce((sum, c) => sum + c.reserve_usd, 0).toFixed(6))

    // The search's own page (Leads): one plain failed-search notice with Try again, saying the person was not charged
    const page = await scan.shown()
    assert.equal(page.lead_count, 0)
    assert.match(page.outcome.detail ?? '', /dazl didn't charge you for this search\./)
    assert.doesNotMatch(`${page.outcome.label} ${page.outcome.detail}`, BILLED)
    assert.deepEqual((page.outcome as { next?: unknown }).next, TRY_AGAIN)
    assert.equal(interruptedSearch('failed', page.error, false), null, 'no Contact support dead end: the failed-search notice with Try again shows')
    const again = await retrySearchBody(scan.db, scan.job.user_id, scan.id)
    assert.deepEqual([again?.query, again?.offer], ['bakery Oakville', 'Office bakery catering'], 'Try again runs the same search')

    // Past scans, the Campaigns list and Home read the history record and agree
    const rec = (await historyJobs(sqliteDb(scan.db), scan.job.user_id)).find(j => j.id === scan.id) as unknown as ScanRecord
    assert.match(scanOutcome(rec).detail ?? '', /dazl didn't charge you for this search\./)
    assert.doesNotMatch(JSON.stringify(scanOutcome(rec)), BILLED)
    assert.deepEqual([plainRun(runStatusOf(rec)).label, plainRun(runStatusOf(rec)).next], [SEARCH_PROBLEM, TRY_AGAIN])
    assert.deepEqual(listed(rec).next, { label: 'Try again', href: '/app/leads', rerun: true })
    assert.equal(home(rec).action?.rerun_job, scan.id)
  })
})

test('#1862 #1727 a free search stopped 16 seconds in with its $0.75 web-search reservation held says it was not charged and used no free search', async () => {
  const raw = new Database(':memory:'); migrateAllSqlite(raw)
  const db = sqliteDb(raw)
  try {
    await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES ('T', 't@example.test', 'n', 'b', 'x', 'y')")
    const T = 1_796_928_000
    const job = await createJob(db, 'T', { business_name: 'b', industry: 'contractors', location: 'Greater Toronto Area' }, null, T)
    await db.run("UPDATE scan_jobs SET status = 'running', claimed_at = ?, attempts = 1 WHERE id = ?", [T, job])
    await db.run("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, settled_at, settled_attempt) VALUES ('r1', 'T', ?, 0.75, 20797, ?, ?, 1)", [job, T - 1, T + 16])
    await db.run("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) VALUES ('w1', 'T', ?, 1, 'llm.anthropic.web_search', 0.75, NULL, 'reserved', NULL, ?, NULL)", [job, T])
    await db.run("UPDATE scan_jobs SET status = 'failed', error = 'accounting_uncertain', finished_at = ?, claimed_at = NULL, funded_by = 'trial', spend_reserved_usd = 0.75, spend_cap_reserved_usd = 0.75 WHERE id = ?", [T + 16, job])

    const page = (await readScanStatus(db, 'T', job))?.outcome as { label: string; detail?: string; next?: unknown }
    assert.equal(page.label, 'Stopped after an interruption')
    assert.match(page.detail ?? '', /You weren't charged, and it didn't use a free search\./)
    assert.doesNotMatch(`${page.label} ${page.detail}`, BILLED)
    assert.deepEqual(page.next, TRY_AGAIN)
    const rec = (await historyJobs(db, 'T')).find(j => j.id === job) as unknown as ScanRecord
    assert.equal(scanOutcome(rec).detail, page.detail, 'Past scans says the same as the search page')
    assert.deepEqual(plainRun(runStatusOf(rec)).next, TRY_AGAIN)
  } finally { raw.close() }
})
