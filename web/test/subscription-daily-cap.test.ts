import test from 'node:test'
import assert from 'node:assert/strict'
import { accountLimits, ownerLimits, sharedPool, migrateSpendPools, poolRows } from '../lib/llm/spend-pool.ts'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'

const env = { DAZL_HERMES_SEARCH: '1', DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: 'owner-a', DAZL_RUN_MAX_USD_USERS: 'owner-a:13.33' }
test('verified subscription owner has no daily ceiling; monthly accounting remains', () => {
  assert.deepEqual(accountLimits('owner-a', env), { day: null, month: 100 })
  assert.deepEqual(ownerLimits('owner-a', env), { day: null, month: 100 })
})
test('other customers retain the daily cap', () => {
  assert.deepEqual(accountLimits('owner-b', env), { day: 10, month: 100 })
})
test('subscription exemption cannot affect a non-Hermes API route', () => {
  assert.deepEqual(accountLimits('owner-a', { ...env, DAZL_HERMES_SEARCH: '0' }), { day: 13.33, month: 100 })
})
test('switching the same subscription identity to API keys restores its daily ceiling', () => {
  const keyed = { ...env, DAZL_MODEL_ACCESS: 'api_key' }
  assert.deepEqual(accountLimits('owner-a', keyed), { day: 13.33, month: 100 })
  assert.deepEqual(ownerLimits('owner-a', keyed), { day: 13.33, month: 100 })
})
test('owner matching is exact, not a prefix or wildcard', () => {
  assert.equal(accountLimits('owner-a-other', env).day, 10)
  assert.equal(accountLimits('owner-a', { ...env, DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS: '*' }).day, 13.33)
})
test('a full daily ledger no longer blocks the subscription owner and is not reset', async () => {
  const raw = new Database(':memory:'); migrateSpendPools(raw)
  const db = sqliteDb(raw), now = Date.UTC(2026, 11, 11, 12) / 1000
  raw.prepare('INSERT INTO tenant_spend_pools VALUES (?, ?, ?, ?, ?, ?)').run('owner-a', 'd:2026-12-11', 13.33, 5, 7, now)
  const pool = sharedPool(db, 'owner-a', accountLimits('owner-a', env), () => now)
  await pool.reserve(1)
  const rows = await poolRows(db, 'owner-a')
  assert.equal(rows.find(r => r.period === 'd:2026-12-11')?.reserved_usd, 13.33)
  assert.equal(rows.find(r => r.period === 'm:2026-12')?.reserved_usd, 1)
  raw.close()
})
