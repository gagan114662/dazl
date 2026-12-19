// A paid Pro plan includes searches (lib/billing/pro-allowance.ts). Before this change the pricing page said "Pro includes no
// extra searches": a new account used its free searches and then could not run another at any price. These run the ACTUAL
// admission path (admitTrialScan, trialRefusal) on both engines. Synthetic accounts; no provider call, no fetch, no spend.
import assert from 'node:assert/strict'
import test from 'node:test'
import type { Db } from '../lib/db/client.ts'
import { admitTrialScan, trialRefusal } from '../lib/billing/trial-budget.ts'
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
// A password account with no Google sign-in: the free rules would ask it to link Google.
const user = async (db: Db, id: string, email: string) => {
  await db.run("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'b', 'x', 'y')", [id, email])
  return { id, email }
}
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
    const a = await admitTrialScan(db, u, { env: PRO_ENV, now: DEC_19 + i })
    assert.ok(a.ok, `included search ${i + 1} is admitted: ${JSON.stringify(a)}`)
  }
  const rows = await db.all<{ reserve_usd: number }>('SELECT reserve_usd FROM trial_reservations WHERE tenant_id = ?', [u.id])
  assert.deepEqual(rows.map(r => Number(r.reserve_usd)), [1, 1, 1, 1, 1], 'each is booked at the Pro reserve, not the free one')
  assert.deepEqual(await admitTrialScan(db, u, { env: PRO_ENV, now: DEC_19 + 9 }), { ok: false, reason: 'plan_month_cap' })
  assert.equal(await trialRefusal(db, u, { env: PRO_ENV, now: DEC_19 + 9 }), 'plan_month_cap', 'the counter agrees with admission')
  // the count is per UTC month
  assert.equal(await trialRefusal(db, u, { env: PRO_ENV, now: JAN_2 }), null)
  assert.ok((await admitTrialScan(db, u, { env: PRO_ENV, now: JAN_2 })).ok, 'next month the allowance is whole again')
})

bothEngines('Pro: unconfigured or unpaid, admission is exactly the free rules', async ({ db }) => {
  const pro = await user(db, uid(7002), 'paid@northwind-traders.example'), free = await user(db, uid(7003), 'free@contoso-supply.example')
  await savePlan(db, pro.id, 'pro')
  // allowance not configured: Pro buys no funded search (today's behaviour) - the free rules ask for Google
  const before = await admitTrialScan(db, pro, { env: FREE_ENV, now: DEC_19 })
  assert.equal(before.ok, false)
  // allowance configured: the free account is still on the free rules, the paid one is admitted
  const f = await admitTrialScan(db, free, { env: PRO_ENV, now: DEC_19 })
  assert.deepEqual(f, before, 'a free account is refused for the same reason with or without the Pro allowance')
  assert.ok((await admitTrialScan(db, pro, { env: PRO_ENV, now: DEC_19 })).ok)
  // a cancelled subscription returns the account to the free rules at once
  await savePlan(db, pro.id, 'free')
  assert.equal((await admitTrialScan(db, pro, { env: PRO_ENV, now: DEC_19 + 1 })).ok, false)
})

bothEngines("Pro: the deployment's day ceiling still binds an included search", async ({ db }) => {
  const u = await user(db, uid(7004), 'ops@fabrikam-freight.example')
  await savePlan(db, u.id, 'pro')
  const env = { ...PRO_ENV, DAZL_TRIAL_GLOBAL_DAILY_USD: '2' }
  assert.ok((await admitTrialScan(db, u, { env, now: DEC_19 })).ok)
  assert.ok((await admitTrialScan(db, u, { env, now: DEC_19 + 1 })).ok)
  assert.deepEqual(await admitTrialScan(db, u, { env, now: DEC_19 + 2 }), { ok: false, reason: 'global_daily_cap' })
})
