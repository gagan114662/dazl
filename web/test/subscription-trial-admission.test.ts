// Subscription-only acceptance accounts must not be refused by an estimated-dollar daily admission ceiling.
// API-key calls, unlisted accounts, website reads and the other trial rules keep their existing limits.
import assert from 'node:assert/strict'
import type { Db } from '../lib/db/client.ts'
import { admitTrialScan, admitTrialSiteReadBudget, trialRefusal } from '../lib/billing/trial-budget.ts'
import { bothEngines } from './helpers/engines.ts'

const NOW = Date.UTC(2026, 11, 24, 12) / 1000
const ID = 'a'.repeat(32)
const EMAIL = 'tester@fixture.example'
const ENV: Record<string, string | undefined> = {
  DAZL_HERMES_SEARCH: '1', DAZL_MODEL_ACCESS: undefined,
  DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: ` ${ID} `,
  DAZL_TRIAL_QA_EXEMPT: EMAIL,
  DAZL_TRIAL_SCAN_RESERVE_USD: '0.75', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '2.25', DAZL_TRIAL_GLOBAL_DAILY_USD: '13.33',
}
const USER = { id: ID, email: EMAIL }
async function fullDay(db: Db) {
  await db.run("INSERT INTO users (id, email, password_hash, salt, email_verified_at) VALUES (?, ?, 'x', 'y', ?)", [ID, EMAIL, NOW - 60])
  await db.run("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)", ['test-subject', ID])
  // A pending reservation already fills the deployment day. It is never deleted, settled or altered by this repair.
  await db.run('INSERT INTO trial_reservations (id, tenant_id, reserve_usd, day, created_at) VALUES (?, ?, 13.33, ?, ?)',
    ['b'.repeat(24), ID, Math.floor(NOW / 86400), NOW])
}

bothEngines('subscription scan passes a full dollar day in both estimate and atomic admission without resetting its ledger', async ({ db }) => {
  await fullDay(db)
  assert.equal(await trialRefusal(db, USER, { env: ENV, now: NOW }), null, 'estimate must offer the subscription search')
  const result = await admitTrialScan(db, USER, { env: ENV, now: NOW })
  assert.equal(result.ok, true, 'actual admission must not return global_daily_cap')
  const rows = await db.all<{ reserve_usd: number }>('SELECT reserve_usd FROM trial_reservations ORDER BY reserve_usd DESC')
  assert.deepEqual(rows.map(r => Number(r.reserve_usd)), [13.33, 0.75], 'old record preserved and new reservation still written')
})

bothEngines('subscription atomic admission independently passes a full day without a preview call', async ({ db }) => {
  await fullDay(db)
  assert.equal((await admitTrialScan(db, USER, { env: ENV, now: NOW })).ok, true, 'actual admission alone must pass')
})

bothEngines('subscription included-plan scan passes the same daily gate, retaining its monthly allowance', async ({ db }) => {
  await fullDay(db)
  await db.run("INSERT INTO tenant_plans (tenant_id, plan) VALUES (?, 'pro')", [ID])
  const env = { ...ENV, DAZL_PRO_INCLUDED_SEARCHES: '50', DAZL_PRO_SCAN_RESERVE_USD: '0.75' }
  assert.equal(await trialRefusal(db, USER, { env, now: NOW }), null)
  assert.equal((await admitTrialScan(db, USER, { env, now: NOW, includedPlan: true })).ok, true)
  const exhausted = { ...env, DAZL_PRO_INCLUDED_SEARCHES: '1' }
  assert.equal(await trialRefusal(db, USER, { env: exhausted, now: NOW }), 'plan_month_cap')
})

for (const [name, changes] of Object.entries({
  'API-key mode': { DAZL_MODEL_ACCESS: 'api_key' },
  'Hermes disabled': { DAZL_HERMES_SEARCH: '0' },
  'unlisted account': { DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: 'another-account' },
  'prefix only': { DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: ID + '-other' },
  wildcard: { DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: '*' },
  'empty list': { DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: '' },
})) bothEngines(`daily dollar ceiling stays binding for ${name}`, async ({ db }) => {
  await fullDay(db)
  const env = { ...ENV, ...changes }
  assert.equal(await trialRefusal(db, USER, { env, now: NOW }), 'global_daily_cap')
  assert.deepEqual(await admitTrialScan(db, USER, { env, now: NOW }), { ok: false, reason: 'global_daily_cap' })
  assert.equal(Number((await db.get<{ n: number }>('SELECT count(*) AS n FROM trial_reservations'))!.n), 1)
})

bothEngines('subscription listing never exempts a website read from its dollar ceiling', async ({ db }) => {
  await fullDay(db)
  assert.equal(await trialRefusal(db, USER, { env: ENV, now: NOW, kind: 'site_read' }), 'global_daily_cap')
  assert.deepEqual(await admitTrialSiteReadBudget(db, USER, { env: ENV, now: NOW }), { ok: false, reason: 'global_daily_cap' })
})

bothEngines('subscription listing changes neither the account total nor missing trial configuration', async ({ db }) => {
  await fullDay(db)
  const normal = { ...ENV, DAZL_TRIAL_QA_EXEMPT: undefined }
  assert.equal(await trialRefusal(db, USER, { env: normal, now: NOW }), 'account_total_cap')
  assert.deepEqual(await admitTrialScan(db, USER, { env: normal, now: NOW }), { ok: false, reason: 'account_total_cap' })
  assert.equal(await trialRefusal(db, USER, { env: { ...ENV, DAZL_TRIAL_GLOBAL_DAILY_USD: undefined }, now: NOW }), 'not_configured')
})
