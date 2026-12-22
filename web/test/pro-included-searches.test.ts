// A paid Pro plan includes searches (lib/billing/pro-allowance.ts). Before this change the pricing page said "Pro includes no
// extra searches": a new account used its free searches and then could not run another at any price. These run the ACTUAL
// admission path (admitTrialScan, trialRefusal) on both engines. Synthetic accounts; no provider call, no fetch, no spend.
import assert from 'node:assert/strict'
import test from 'node:test'
import { sqliteDb, type Db } from '../lib/db/client.ts'
import { admitTrialScan, proSearchOffer, trialRefusal } from '../lib/billing/trial-budget.ts'
import { readTrialAdmissionStatus } from '../lib/scan/trial.ts'
import { proAllowance, proMonthMaxUsd } from '../lib/billing/pro-allowance.ts'
import { priceDisclosure, PRICE_DISCLOSURE, savePlan } from '../lib/plans.ts'
import { TRIAL_REFUSAL_COPY } from '../lib/trial-copy.ts'
import { bothEngines } from './helpers/engines.ts'

const FREE_ENV: Record<string, string | undefined> = {
  DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-api03-PROPROPROPROPROPROPROPROPROPROPROPRO', DAZL_TRIAL_SCAN_RESERVE_USD: '0.30',
  DAZL_TRIAL_ACCOUNT_TOTAL_USD: '1', DAZL_TRIAL_GLOBAL_DAILY_USD: '10',
}
const PRO_ENV = { ...FREE_ENV, DAZL_PRO_INCLUDED_SEARCHES: '5', DAZL_PRO_SCAN_RESERVE_USD: '1' }
const uid = (n: number) => n.toString(16).padStart(32, '0')
// An account that signed in with Google, as a free search requires; google: false is a password account that never linked it.
const user = async (db: Db, id: string, email: string, google = true) => {
  await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'b', 'x', 'y')", [id, email])
  if (google) await db.run("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)", [`sub-${id}`, id])
  return { id, email }
}
// a search a person starts (POST /api/scan passes includedPlan); a saved play's run leaves it out
const START = { includedPlan: true }
const DEC_19 = Math.floor(Date.UTC(2026, 11, 19, 12) / 1000), JAN_2 = Math.floor(Date.UTC(2027, 0, 2, 12) / 1000)

test('the Pro allowance is off unless both numbers are set, and the disclosure follows the configuration', () => {
  assert.equal(proAllowance(FREE_ENV), null)
  assert.equal(proAllowance({ ...FREE_ENV, DAZL_PRO_INCLUDED_SEARCHES: '5' }), null, 'no reserve: off')
  assert.equal(proAllowance({ ...FREE_ENV, DAZL_PRO_SCAN_RESERVE_USD: '1' }), null, 'no count: off')
  assert.equal(proAllowance({ ...PRO_ENV, DAZL_PRO_INCLUDED_SEARCHES: '2.5' }), null, 'a part search is not a count')
  assert.equal(proAllowance({ ...PRO_ENV, DAZL_PRO_INCLUDED_SEARCHES: '0' }), null)
  assert.deepEqual(proAllowance(PRO_ENV), { searchesPerMonth: 5, reserveUsd: 1 })
  assert.equal(proMonthMaxUsd(proAllowance(PRO_ENV)!), 5)
  assert.equal(priceDisclosure(FREE_ENV), PRICE_DISCLOSURE, 'unconfigured: the published text is unchanged')
  assert.match(priceDisclosure(PRO_ENV), /^Pro includes 5 searches a month, paid for by Dazl/)
  assert.doesNotMatch(priceDisclosure(PRO_ENV), /no extra searches/)
  assert.match(TRIAL_REFUSAL_COPY.plan_month_cap.text, /Pro plan includes this month/)
})

bothEngines('Pro: a paying account runs its included searches at the Pro reserve, then stops at the month count', async ({ db }) => {
  const u = await user(db, uid(7001), 'buyer@acme-widgets.example')
  await savePlan(db, u.id, 'pro')
  for (let i = 0; i < 5; i++) {
    const a = await admitTrialScan(db, u, { ...START, env: PRO_ENV, now: DEC_19 + i })
    assert.ok(a.ok, `included search ${i + 1} is admitted: ${JSON.stringify(a)}`)
  }
  const rows = await db.all<{ reserve_usd: number }>('SELECT reserve_usd FROM trial_reservations WHERE tenant_id = ?', [u.id])
  assert.deepEqual(rows.map(r => Number(r.reserve_usd)), [1, 1, 1, 1, 1], 'each is booked at the Pro reserve, not the free one')
  assert.deepEqual(await admitTrialScan(db, u, { ...START, env: PRO_ENV, now: DEC_19 + 9 }), { ok: false, reason: 'plan_month_cap' })
  assert.equal(await trialRefusal(db, u, { env: PRO_ENV, now: DEC_19 + 9 }), 'plan_month_cap', 'the counter agrees with admission')
  // the count is per UTC month
  assert.equal(await trialRefusal(db, u, { env: PRO_ENV, now: JAN_2 }), null)
  assert.ok((await admitTrialScan(db, u, { ...START, env: PRO_ENV, now: JAN_2 })).ok, 'next month the allowance is whole again')
})

bothEngines('Pro: unconfigured or unpaid, admission is exactly the free rules', async ({ db }) => {
  const pro = await user(db, uid(7002), 'paid@northwind-traders.example', false), free = await user(db, uid(7003), 'free@contoso-supply.example', false)
  await savePlan(db, pro.id, 'pro')
  // allowance not configured: Pro buys no funded search (today's behaviour) - the free rules ask for Google
  const before = await admitTrialScan(db, pro, { ...START, env: FREE_ENV, now: DEC_19 })
  assert.equal(before.ok, false)
  // allowance configured: the free account is still on the free rules, the paid one is admitted
  const f = await admitTrialScan(db, free, { ...START, env: PRO_ENV, now: DEC_19 })
  assert.deepEqual(f, before, 'a free account is refused for the same reason with or without the Pro allowance')
  // review round 1: a payment loosens no sign-in rule - the paid account without Google is asked for it, as a free one is
  assert.deepEqual(await admitTrialScan(db, pro, { ...START, env: PRO_ENV, now: DEC_19 }), { ok: false, reason: 'google_required' })
  await db.run("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', 'sub-linked', ?)", [pro.id])
  assert.ok((await admitTrialScan(db, pro, { ...START, env: PRO_ENV, now: DEC_19 })).ok)
  // a cancelled subscription returns the account to the free rules at once
  await savePlan(db, pro.id, 'free')
  assert.equal((await admitTrialScan(db, pro, { ...START, env: PRO_ENV, now: DEC_19 + 1 })).ok, false)
})

bothEngines("Pro: the deployment's day ceiling still binds an included search", async ({ db }) => {
  const u = await user(db, uid(7004), 'ops@fabrikam-freight.example')
  await savePlan(db, u.id, 'pro')
  const env = { ...PRO_ENV, DAZL_TRIAL_GLOBAL_DAILY_USD: '2' }
  assert.ok((await admitTrialScan(db, u, { ...START, env, now: DEC_19 })).ok)
  assert.ok((await admitTrialScan(db, u, { ...START, env, now: DEC_19 + 1 })).ok)
  assert.deepEqual(await admitTrialScan(db, u, { ...START, env, now: DEC_19 + 2 }), { ok: false, reason: 'global_daily_cap' })
})

bothEngines('Pro: a saved play\'s run never draws on the included searches, and the month dollar limit stops a search under the count', async ({ db }) => {
  const u = await user(db, uid(7005), 'lead@tailspin-toys.example')
  await savePlan(db, u.id, 'pro')
  // no includedPlan (lib/play-funding.ts admitTrialRun): the free rules and the free reserve, whatever the plan
  const run = await admitTrialScan(db, u, { env: PRO_ENV, now: DEC_19 })
  assert.ok(run.ok)
  assert.deepEqual((await db.all<{ reserve_usd: number }>('SELECT reserve_usd FROM trial_reservations WHERE tenant_id = ?', [u.id])).map(r => Number(r.reserve_usd)), [0.3])
  // a search dazl paid for earlier in the month counts toward the included ones: 1 used, 4 left
  for (let i = 0; i < 4; i++) assert.ok((await admitTrialScan(db, u, { ...START, env: PRO_ENV, now: DEC_19 + 1 + i })).ok)
  assert.deepEqual(await admitTrialScan(db, u, { ...START, env: PRO_ENV, now: DEC_19 + 9 }), { ok: false, reason: 'plan_month_cap' })
  // the dollar limit (count x reserve = US$5): two searches that booked 2.4 each leave no room for a third at 1
  const v = await user(db, uid(7006), 'owner@wingtip-labs.example')
  await savePlan(db, v.id, 'pro')
  await db.run("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at) SELECT 'm' || id, ?, NULL, 2.4, day, created_at FROM trial_reservations WHERE tenant_id = ? LIMIT 2", [v.id, u.id])
  assert.deepEqual(await admitTrialScan(db, v, { ...START, env: PRO_ENV, now: DEC_19 + 20 }), { ok: false, reason: 'plan_month_cap' })
})

// The offer read the configured count alone, so it promised included searches a deployment without Dazl-funded searches refuses.
bothEngines('Pro: the offer calls its included searches ready exactly when a Pro account\'s search is admitted', async ({ db }) => {
  const u = await user(db, uid(7007), 'founder@adventure-works.example')
  await savePlan(db, u.id, 'pro')
  const cases: [string, Record<string, string | undefined>, boolean][] = [
    ['configured and funded', PRO_ENV, true],
    ['no operator key', { ...PRO_ENV, DAZL_TRIAL_ANTHROPIC_KEY: undefined }, false],
    ['no day ceiling', { ...PRO_ENV, DAZL_TRIAL_GLOBAL_DAILY_USD: undefined }, false],
  ]
  for (const [name, env, ready] of cases) {
    assert.deepEqual(proSearchOffer(env as NodeJS.ProcessEnv), { includedSearches: 5, ready }, name)
    // POST /api/scan asks the trial status first, then admission
    const status = await readTrialAdmissionStatus(db, u.id, '203.0.113.9', new Date(DEC_19 * 1000), env as NodeJS.ProcessEnv)
    const admitted = status.funded && (await admitTrialScan(db, u, { ...START, env, now: DEC_19 })).ok
    assert.equal(admitted, ready, `${name}: admission agrees with the offer`)
  }
  assert.deepEqual(proSearchOffer(FREE_ENV as NodeJS.ProcessEnv), { includedSearches: 0, ready: true }, 'no allowance configured')
})

test('the runner holds a job to the reserve its admission booked, not to the plan as it is later', async () => {
  const { default: Database } = await import('better-sqlite3')
  const { migrateTrialBudget } = await import('../lib/billing/trial-budget.ts')
  const { bookedTrialReserve } = await import('../lib/scan/runner.ts')
  const raw = new Database(':memory:')
  try {
    migrateTrialBudget(raw)
    const db = sqliteDb(raw)
    raw.prepare("INSERT INTO trial_reservations (id, tenant_id, job_id, reserve_usd, day, created_at) VALUES ('r1', 'T', 'J', 1, 1, 1), ('r2', 'OTHER', 'J', 9, 1, 1)").run()
    assert.equal(await bookedTrialReserve(db, { id: 'J', user_id: 'T' }), 1, "this workspace's own reservation for this job")
    assert.equal(await bookedTrialReserve(db, { id: 'none', user_id: 'T' }), null, 'no reservation: the caller uses the configured reserve')
    raw.exec('DROP TABLE trial_reservations')
    assert.equal(await bookedTrialReserve(db, { id: 'J', user_id: 'T' }), null, 'an unreadable store never raises the limit')
  } finally { raw.close() }
})
