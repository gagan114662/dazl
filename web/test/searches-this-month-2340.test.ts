// #2340 "Explain what consumed capacity, what succeeded and when capacity resets": Settings > Plan lists each search of the
// month with what it used and what was recorded for it. The rows are shaped like the prod ledgers the #1727 fixtures cite
// (a US$0.30 free-search reserve, a settled model call, a step left reserved at US$0.084666 after an interruption).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bothEngines } from './helpers/engines.ts'
import type { Db } from '../lib/db/client.ts'
import { createJob } from '../lib/scan/store-db.ts'
import { countScansThisMonth, savePlan } from '../lib/plans.ts'
import { ledger, proMonthLedger, trialDay, type LedgerRow } from '../lib/billing/trial-budget.ts'
import { MONTH_SEARCHES_LIMIT, nextMonthStartSeconds, searchesThisMonth, type MonthSearch } from '../lib/billing/searches-this-month.ts'
import { costText, monthSummary, resetText, resultText, searchUseText } from '../lib/billing/searches-this-month-copy.ts'

const DEC_1 = Date.UTC(2026, 11, 1) / 1000
const NOW = DEC_1 + 22 * 86400 + 16 * 3600 // 2026-12-23 16:00 UTC
const CALL = 'INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, NULL, ?, ?)'
const RESERVATION = 'INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at, settled_at, settled_attempt) VALUES (?, ?, ?, 0.30, ?, ?, ?, ?)'
const LEDGER = 'SELECT r.tenant_id, r.kind, r.reserve_usd, r.spent_usd, r.day, r.created_at, r.settled_at, r.settled_attempt, r.given_back_at, j.status, j.error, j.candidates, j.attempts, j.spend_reserved_usd, j.spend_cap_reserved_usd FROM trial_reservations r LEFT JOIN scan_jobs j ON j.id = r.job_id AND j.user_id = r.tenant_id WHERE r.tenant_id = ?'
// The Pro offer as a deployment configures it (lib/billing/pro-allowance.ts: both numbers set)
const PRO_ENV = { DAZL_PRO_INCLUDED_SEARCHES: '5', DAZL_PRO_SCAN_RESERVE_USD: '1' }

async function search(db: Db, tenant: string, at: number, end: { status: 'done' | 'failed' | 'running'; error?: string; trial?: boolean; capUsd?: number; watch?: string; csvDomain?: string }): Promise<string> {
  const id = await createJob(db, tenant, { business_name: 'Example Co', industry: 'logistics', location: 'Ontario' }, null, at)
  await db.run("UPDATE scan_jobs SET status = 'running', claimed_at = ?, attempts = 1 WHERE id = ?", [at, id])
  if (end.status !== 'running') await db.run('UPDATE scan_jobs SET status = ?, error = ?, finished_at = ?, claimed_at = NULL WHERE id = ?', [end.status, end.error ?? null, at + 600, id])
  await db.run("UPDATE scan_jobs SET funded_by = ?, spend_cap_usd = ?, watch_id = ?, csv_domain = ? WHERE id = ?", [end.trial ? 'trial' : 'user', end.capUsd ?? 3.3333, end.watch ?? null, end.csvDomain ?? null, id])
  return id
}

async function seedMonth(db: Db) {
  // A finished free search: one model call settled at its reported cost, one left reserved when it never answered.
  const free = await search(db, 'A', NOW - 3600, { status: 'done', trial: true })
  await db.run(CALL, ['c1', 'A', free, 'llm.anthropic', 0.2117, 0.1026, 'settled', NOW - 3590, NOW - 3500])
  await db.run(CALL, ['c2', 'A', free, 'llm.anthropic', 0.084666, null, 'reserved', NOW - 3400, null])
  await db.run('UPDATE scan_jobs SET spend_cap_reserved_usd = ? WHERE id = ?', [0.1026 + 0.084666, free])
  await db.run(RESERVATION, ['r1', 'A', free, trialDay(NOW, 'UTC'), NOW - 3600, NOW - 2900, 1])
  // A free search that failed: once settled it gives its place back (owner rule 2026-12-12).
  const failedFree = await search(db, 'A', NOW - 7200, { status: 'failed', error: 'provider_rejected', trial: true })
  await db.run(RESERVATION, ['r2', 'A', failedFree, trialDay(NOW, 'UTC'), NOW - 7200, NOW - 6500, 1])
  // A free search still running holds its place.
  const running = await search(db, 'A', NOW - 60, { status: 'running', trial: true })
  await db.run(RESERVATION, ['r3', 'A', running, trialDay(NOW, 'UTC'), NOW - 60, null, null])
  // A weekly watch's run on the workspace's own connection, stopped by the person: it keeps its place in the monthly count.
  const watched = await search(db, 'A', DEC_1 + 2 * 86400, { status: 'failed', error: 'cancelled', watch: 'w-weekly' })
  await db.run(CALL, ['c3', 'A', watched, 'llm.anthropic', 0.15, 0.0412, 'settled', DEC_1 + 2 * 86400 + 5, DEC_1 + 2 * 86400 + 60])
  await db.run('UPDATE scan_jobs SET spend_cap_reserved_usd = 0.0412 WHERE id = ?', [watched])
  // A domain import, and a scheduled search's run (monitors.ts records it in monitor_runs; the job itself carries no watch_id).
  const imported = await search(db, 'A', DEC_1 + 10 * 86400, { status: 'done', csvDomain: 'example.com' })
  const monitored = await search(db, 'A', DEC_1 + 5 * 86400, { status: 'done' })
  await db.run('INSERT INTO monitors (id, user_id, query, interval_hours, created_at) VALUES (?, ?, ?, 168, ?)', ['m1', 'A', 'companies opening a new office', DEC_1])
  await db.run('INSERT INTO monitor_runs (id, monitor_id, job_id, ran_at) VALUES (?, ?, ?, ?)', ['mr1', 'm1', monitored, DEC_1 + 5 * 86400])
  // An own-connection search that failed is not counted; one started on the first second of the month is in the month.
  const ownFailed = await search(db, 'A', DEC_1, { status: 'failed', error: 'source_error' })
  // Not this month, and not this workspace: neither appears.
  const november = await search(db, 'A', DEC_1 - 1, { status: 'done' })
  const other = await search(db, 'B', NOW - 100, { status: 'done', trial: true })
  return { free, failedFree, running, imported, monitored, watched, ownFailed, november, other }
}

bothEngines('#2340 each search of the month says how it started and what it used, by the rules the counters use', async ({ db }) => {
  const s = await seedMonth(db)
  const m = await searchesThisMonth(db, 'A', NOW, {})
  assert.deepEqual(m.searches.map(r => r.id), [s.running, s.free, s.failedFree, s.imported, s.monitored, s.watched, s.ownFailed], 'this month only, newest first, this workspace only')
  const by = new Map(m.searches.map(r => [r.id, r]))
  assert.deepEqual([...by.values()].map(r => [r.started, r.status, r.use, r.paid_by_dazl, r.draws_on]), [
    ['you', 'running', 'free_settling', true, 'free'],
    ['you', 'done', 'free_used', true, 'free'],
    ['you', 'failed', 'free_given_back', true, 'free'],
    ['import', 'done', 'counted', false, null],
    ['recurring', 'done', 'counted', false, null],
    ['recurring', 'failed', 'counted', false, null],
    ['you', 'failed', 'not_counted', false, null],
  ])
  const free = by.get(s.free)!
  assert.equal(free.limit_usd, 0.3, "a free search's limit is its own reserve, below the search cap")
  assert.equal(by.get(s.watched)!.limit_usd, 3.3333)
  assert.deepEqual([free.unsettled_steps, free.unsettled_usd], [1, 0.084666])
  assert.ok(Math.abs(free.cost_usd! - 0.187266) < 1e-9, 'the cost is the cap ledger total: settled 0.1026 plus 0.084666 still reserved')

  // The month's counts agree with the counters that enforce them.
  assert.equal(m.searches.filter(r => r.use === 'counted').length, await countScansThisMonth(db, 'A', new Date(NOW * 1000)))
  const rows = await db.all<LedgerRow>(LEDGER, ['A'])
  assert.equal(m.searches.filter(r => r.use === 'free_used' || r.use === 'free_settling').length, ledger(rows, 'A', trialDay(NOW, 'UTC')).attempts)

  assert.equal(m.allowance, 'free')
  assert.equal(m.resets_at, Date.UTC(2027, 0, 1) / 1000)
  assert.equal(m.more, false)

  const b = await searchesThisMonth(db, 'B', NOW, {})
  assert.deepEqual(b.searches.map(r => r.id), [s.other], "another workspace reads only its own search, not A's")
})

// Review of #2596: on a Pro plan a search started by hand is admitted as an included search (POST /api/scan, includedPlan), a
// saved play's run by the free rules (lib/play-funding.ts); both count toward the month's included searches (proMonthLedger,
// pinned by test/pro-included-searches.test.ts). A workspace with its own connection runs its searches on it, whatever the plan.
bothEngines('#2340 on a Pro plan each Dazl-paid search names the count it drew on, and an own connection decides the reset', async ({ db }) => {
  await savePlan(db, 'P', 'pro')
  const byHand = await search(db, 'P', NOW - 3600, { status: 'done', trial: true })
  await db.run(RESERVATION, ['p1', 'P', byHand, trialDay(NOW, 'UTC'), NOW - 3600, NOW - 2900, 1])
  await db.run('UPDATE scan_jobs SET spend_cap_reserved_usd = 0.25 WHERE id = ?', [byHand])
  const play = await search(db, 'P', NOW - 7200, { status: 'done', trial: true, watch: 'w-first-play' })
  await db.run(RESERVATION, ['p2', 'P', play, trialDay(NOW, 'UTC'), NOW - 7200, NOW - 6500, 1])
  await db.run('UPDATE scan_jobs SET spend_cap_reserved_usd = 0.25 WHERE id = ?', [play])

  const m = await searchesThisMonth(db, 'P', NOW, PRO_ENV)
  assert.equal(m.allowance, 'included')
  assert.deepEqual(m.searches.map(r => [r.id, r.draws_on]), [[byHand, 'included'], [play, 'free_and_included']])
  assert.deepEqual(m.searches.map(searchUseText), ['Used an included search', "Used a free search and one of this month's included searches"])
  assert.deepEqual(m.searches.map(costText), ['Recorded cost $0.25 of a $0.30 limit. Included in your plan.', 'Recorded cost $0.25 of a $0.30 limit. Paid by dazl, not you.'])
  assert.equal(m.searches.filter(r => r.use === 'free_used' || r.use === 'free_settling').length, proMonthLedger(await db.all<LedgerRow>(LEDGER, ['P']), 'P', trialDay(NOW, 'UTC')).attempts,
    "the rows that used an included search agree with the Pro month's own count")

  await db.run("INSERT INTO tenant_llm_keys (tenant_id, vendor, ciphertext, last4, validated_at) VALUES ('P', 'anthropic', 'ciphertext-test', 'x0x0', ?)", [NOW])
  const own = await searchesThisMonth(db, 'P', NOW, PRO_ENV)
  assert.equal(own.allowance, 'own', 'with its own connection, a Pro workspace runs its searches on it, so the monthly count is what resets')
  assert.equal(resetText(own), "This month's search count starts again on January 1 (UTC).")
  assert.deepEqual(own.searches.map(r => r.draws_on), ['included', 'free_and_included'], 'the searches already paid by dazl keep what they drew on')
})

// Review of #2596: with more than a page of searches, the summary's amounts are of the searches shown, never the month's.
bothEngines('#2340 a month past the page limit says its totals are of the newest searches shown', async ({ db }) => {
  for (let i = 0; i <= MONTH_SEARCHES_LIMIT; i++) {
    const id = await search(db, 'C', NOW - 60 * (i + 1), { status: 'done' })
    await db.run('UPDATE scan_jobs SET spend_cap_reserved_usd = 0.25 WHERE id = ?', [id])
  }
  const m = await searchesThisMonth(db, 'C', NOW, {})
  assert.equal(m.searches.length, 200)
  assert.equal(m.more, true)
  assert.equal(monthSummary(m), 'More than 200 searches this month. The newest 200 are shown. Recorded cost of the finished and stopped searches shown: $50.00.',
    'the 201st search ($0.25) is neither listed nor added')
})

test('#2340 the month starts again at 00:00 UTC on the first, across a year end', () => {
  assert.equal(nextMonthStartSeconds(Date.UTC(2026, 11, 31, 23, 59, 59) / 1000), Date.UTC(2027, 0, 1) / 1000)
  assert.equal(nextMonthStartSeconds(Date.UTC(2027, 0, 1) / 1000), Date.UTC(2027, 1, 1) / 1000)
  assert.equal(resetText({ allowance: 'own', resets_at: Date.UTC(2027, 0, 1) / 1000 }), "This month's search count starts again on January 1 (UTC).")
  assert.equal(resetText({ allowance: 'included', resets_at: Date.UTC(2027, 1, 1) / 1000 }), 'Included searches start again on February 1 (UTC).')
  assert.equal(resetText({ allowance: 'free', resets_at: Date.UTC(2027, 0, 1) / 1000 }), 'Free searches are per account and do not start again each month.')
})

test('#2340 each row names what it used and what was recorded, never as an invoice', () => {
  const row = (o: Partial<MonthSearch>): MonthSearch => ({ id: 'j', at: NOW, started: 'you', status: 'done', error: null, use: 'free_used', paid_by_dazl: true, draws_on: 'free', cost_usd: 0.187266, unsettled_steps: 1, unsettled_usd: 0.084666, limit_usd: 0.3, ...o })
  assert.equal(costText(row({})), 'Recorded cost $0.1873 of a $0.30 limit, including one paid step counted at the $0.0847 set aside because it never reported a cost. Paid by dazl, not you.')
  assert.equal(costText(row({ unsettled_steps: 0, unsettled_usd: 0, limit_usd: 3.3333, draws_on: 'included' })), 'Recorded cost $0.1873 of a $3.3333 limit. Included in your plan.')
  assert.equal(costText(row({ paid_by_dazl: false, draws_on: null, unsettled_steps: 0, unsettled_usd: 0, cost_usd: 0.0412, limit_usd: 3.3333, status: 'failed', error: 'cancelled' })), 'Recorded cost $0.0412 of a $3.3333 limit.')
  // #2124: a failed search is never charged by Dazl; one on the workspace's own connection may still be billed by its provider.
  assert.equal(costText(row({ status: 'failed', error: 'provider_rejected' })), "You weren't charged.")
  assert.equal(costText(row({ status: 'failed', error: 'source_error', paid_by_dazl: false, draws_on: null })), "dazl didn't charge you for this search.")
  assert.equal(costText(row({ status: 'running', cost_usd: null })), 'Can spend up to its $0.30 limit.')
  assert.equal(costText(row({ cost_usd: null })), 'Its cost could not be read.')
  assert.deepEqual(['free_used', 'free_given_back', 'free_settling', 'counted', 'not_counted', 'unknown'].map(use => searchUseText(row({ use: use as MonthSearch['use'] }))),
    ['Used a free search', 'Did not use a free search', 'Holds a free search until it settles', "Counted in this month's searches", "Not counted in this month's searches", null])
  assert.deepEqual(['free_used', 'free_given_back', 'free_settling'].map(use => searchUseText(row({ use: use as MonthSearch['use'], draws_on: 'included' }))),
    ['Used an included search', 'Did not use an included search', 'Holds an included search until it settles'])
  assert.deepEqual(['free_used', 'free_given_back', 'free_settling'].map(use => searchUseText(row({ use: use as MonthSearch['use'], draws_on: 'free_and_included' }))),
    ["Used a free search and one of this month's included searches", "Did not use a free search or one of this month's included searches", "Holds a free search and one of this month's included searches until it settles"])
  assert.deepEqual([row({}), row({ status: 'enriching' }), row({ status: 'failed', error: 'cancelled' }), row({ status: 'failed', error: 'timeout' }), row({ status: 'running' }), row({ status: 'pending' })].map(resultText),
    ['Finished', 'Finishing', 'Stopped by you', 'Did not finish', 'Running', 'Waiting to start'])
  const month = [row({}), row({ status: 'failed', error: 'cancelled', paid_by_dazl: false, cost_usd: 0.0412, started: 'recurring' }), row({ status: 'failed', error: 'provider_rejected', cost_usd: 0.0255 })]
  assert.equal(monthSummary({ searches: month, more: false }), '3 searches this month, 1 started by a recurring search. Recorded cost of finished and stopped searches: $0.2285, of which dazl paid $0.1873.')
  assert.equal(monthSummary({ searches: [], more: false }), 'No searches yet this month.')
  assert.equal(monthSummary({ searches: month, more: true }), 'More than 3 searches this month. The newest 3 are shown, 1 of them started by a recurring search. Recorded cost of the finished and stopped searches shown: $0.2285, of which dazl paid $0.1873.')
  for (const s of [...month, row({ draws_on: 'included' })]) for (const more of [false, true]) assert.doesNotMatch(`${costText(s)} ${monthSummary({ searches: month, more })}`, /invoice|bill/i)
})
