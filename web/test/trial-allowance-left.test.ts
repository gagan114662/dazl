// The cost screen's "N of $1.00 free trial allowance left" line (#409 trial UX follow-up). Read-only: admission, the $0.30 / $1 / $10 caps and
// the confirmation ack are untouched.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Db } from '../lib/db/client.ts'
import { admitTrialScan, linkTrialReservation, settleTrialReservation, trialAllowanceLeft, trialDay } from '../lib/billing/trial-budget.ts'
import { estimateRun } from '../lib/scan/price-estimate.ts'
import { guardProvider, SpendGuard } from '../lib/llm/spend-guard.ts'
import { subscriptionProvider } from '../lib/llm/subscription-provider.ts'
import { runWithScanSpend, scanCapConfig } from '../lib/scan/spend-cap.ts'
import { historyJobs } from '../lib/scan/history-jobs.ts'
import { bothEngines } from './helpers/engines.ts'
import { CONTRACT, costing, GATEWAY, withEnv } from './helpers/search-budget-world.ts'

const NOW = 1_800_000_000
const caps = { DAZL_TRIAL_SCAN_RESERVE_USD: '0.30', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '1', DAZL_TRIAL_GLOBAL_DAILY_USD: '10', TINYFISH_API_KEY: 'tf-fixture', DAZL_TRIAL_TINYFISH_SEARCH_USD: '0', DAZL_TRIAL_TINYFISH_FETCH_USD: '0' }
const mkUser = async (db: Db, id: string, email: string) => {
  await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'b', 'x', 'y')", [id, email])
  await db.run("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)", [`sub-${id}`, id])
  return { id, email }
}
let n = 0
const scan = async (db: Db, u: { id: string; email: string }, o: { status: string; error: string | null; spent: number; settle: boolean }) => {
  const a = await admitTrialScan(db, u, { env: caps, now: NOW }); assert.ok(a.ok, JSON.stringify(a))
  const id = `alw${String(++n).padStart(21, '0')}`
  await db.run("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, error, created_at, spend_reserved_usd, finished_at) VALUES (?, ?, 'b', 'i', 'l', ?, ?, ?, ?, ?)", [id, u.id, o.status, o.error, NOW, o.spent, NOW])
  await linkTrialReservation(db, u.id, a.reservation, id)
  if (o.settle) await settleTrialReservation(db, id, Number((await db.get<{ a: number }>('SELECT attempts AS a FROM scan_jobs WHERE id = ?', [id]))!.a), NOW)
  return id
}
const left = (db: Db, id: string, env: Record<string, string | undefined> = caps) => trialAllowanceLeft(db, id, { env, now: NOW })

bothEngines('allowance left: a fresh account has all of it; settled scans count what they recorded; a running one counts its full reserve', async ({ db }) => {
  const u = await mkUser(db, 'a'.repeat(32), 'a@gmail.com')
  assert.deepEqual(await left(db, u.id), { left_usd: 1, total_usd: 1 })
  await scan(db, u, { status: 'done', error: null, spent: 0.12, settle: true })
  const a = (await left(db, u.id))!
  assert.ok(Math.abs(a.left_usd - 0.88) < 1e-9, `left ${a.left_usd}`)
  await scan(db, u, { status: 'running', error: null, spent: 0.02, settle: false })
  const b = (await left(db, u.id))!
  assert.ok(Math.abs(b.left_usd - 0.58) < 1e-9, `0.12 recorded + 0.30 reserve for the running scan: left ${b.left_usd}`)
})
bothEngines('#2726 a completed subscription scan does not debit the trial allowance for its model guard', async ({ db }) => {
  const u = await mkUser(db, 'e'.repeat(32), 'trial-user@example.com')
  const id = await scan(db, u, { status: 'running', error: null, spent: 0, settle: false })
  const attempt = Number((await db.get<{ attempts: number }>('SELECT attempts FROM scan_jobs WHERE id = ?', [id]))!.attempts)
  const guard = new SpendGuard(0.3)
  const provider = guardProvider(subscriptionProvider, guard)
  const gateway: typeof fetch = async url => new URL(String(url)).pathname === '/health' ? Response.json(CONTRACT)
    : Response.json({ model: CONTRACT.model, response: 'Draft copy', usage: costing(0.012) })
  await withEnv({ HERMES_GATEWAY_URL: GATEWAY, DAZL_HERMES_GATEWAY_TOKEN: 'fixture-service-token-only', DAZL_MODEL_ACCESS: 'subscription', DAZL_HERMES_SEARCH: '1' },
    () => runWithScanSpend({ db, jobId: id, tenantId: u.id, attempt, cap: scanCapConfig({}), accountLimits: null },
      () => provider.complete!('', 'Read the search request', gateway, 600)))
  assert.ok(guard.reservedUsd > 0)
  await db.run("UPDATE scan_jobs SET status = 'done', spend_reserved_usd = ?, funded_by = 'trial' WHERE id = ?", [guard.reservedUsd, id])
  await settleTrialReservation(db, id, attempt, NOW)
  assert.deepEqual(await left(db, u.id), { left_usd: 1, total_usd: 1 })
  assert.equal((await historyJobs(db, u.id)).find(j => j.id === id)?.spend_usd, 0)
})

bothEngines('allowance left: another account\'s trial work never counts; never below 0', async ({ db }) => {
  const u = await mkUser(db, 'b'.repeat(32), 'b@gmail.com'), v = await mkUser(db, 'c'.repeat(32), 'c@gmail.com')
  await scan(db, v, { status: 'done', error: null, spent: 0.3, settle: true })
  assert.equal((await left(db, u.id))!.left_usd, 1)
  for (const s of [0.3, 0.3]) await scan(db, u, { status: 'done', error: null, spent: s, settle: true })
  assert.ok(Math.abs((await left(db, u.id))!.left_usd - 0.4) < 1e-9)
  assert.equal((await left(db, u.id, { ...caps, DAZL_TRIAL_ACCOUNT_TOTAL_USD: '0.1' }))!.left_usd, 0, 'a smaller total than recorded spend clamps to 0')
})
bothEngines('allowance left: an unconfigured trial or an unreadable ledger gives no line (null), never a guess', async ({ db }) => {
  const u = await mkUser(db, 'd'.repeat(32), 'd@gmail.com')
  assert.equal(await left(db, u.id, {}), null, 'no wallet ceilings configured')
  const broken = { ...db, all: async () => { throw new Error('db down') } } as unknown as Db
  assert.equal(await trialAllowanceLeft(broken, u.id, { env: caps, now: NOW }), null)
  assert.equal(trialDay(NOW, 'UTC') > 0, true)
})

const base = { budget: null, limited: true, trialReserveUsd: 0.3 } as const
test('estimate: the allowance rides on a trial estimate, never on an own-key one, garbage is dropped, and the ack does not depend on it', () => {
  const none = estimateRun({ ...base, payer: 'trial' })
  const withA = estimateRun({ ...base, payer: 'trial', trialAllowance: { left_usd: 0.64, total_usd: 1 } })
  assert.deepEqual(withA.trial_allowance, { left_usd: 0.64, total_usd: 1 })
  assert.equal(none.trial_allowance, undefined)
  assert.equal(withA.ack, none.ack, 'display only: POST /api/scan (which does not read it) must still accept the ack')
  assert.equal(estimateRun({ ...base, payer: 'you', trialAllowance: { left_usd: 0.64, total_usd: 1 } }).trial_allowance, undefined)
  for (const bad of [{ left_usd: NaN, total_usd: 1 }, { left_usd: -1, total_usd: 1 }, { left_usd: 2, total_usd: 1 }, { left_usd: 0.5, total_usd: 0 }]) assert.equal(estimateRun({ ...base, payer: 'trial', trialAllowance: bad }).trial_allowance, undefined)
  assert.deepEqual(withA.verdict, none.verdict, 'the verdict does not change')
})

test('estimate: the allowance line is dropped whenever a trial refusal blocks, one case per refusal reason; unknown and not_configured reasons do not block so it stays', () => {
  const allowance = { left_usd: 0.4, total_usd: 1 }
  for (const why of ['attempts_cap', 'account_total_cap', 'global_daily_cap', 'domain_used', 'google_required']) {
    const e = estimateRun({ ...base, payer: 'trial', trialRefusal: why, trialAllowance: allowance })
    assert.equal(e.verdict.ok, false, `${why} blocks`)
    assert.equal(e.trial_allowance, undefined, `${why}: no allowance line beside a refusal`)
  }
  for (const why of ['not_configured', 'something_new', null]) {
    const e = estimateRun({ ...base, payer: 'trial', trialRefusal: why, trialAllowance: allowance })
    assert.equal(e.verdict.ok, true, `${why} does not block`)
    assert.deepEqual(e.trial_allowance, allowance, `${why}: the line still shows`)
  }
})
