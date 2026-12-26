// Intent (task brief, 2026-12-21): while searches run on the operator's plans only the listed test accounts may search, the rest
// see a waiting list, and one setting (DAZL_MODEL_ACCESS=api_key) moves everything to API keys.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { limitedToEarlyAccounts, onWaitingList, scheduledRunWaits } from '../lib/scan/waiting-list.ts'
import { createMonitor, runDueMonitors } from '../lib/monitors.ts'
import { createWatch, runDueWatches } from '../lib/watch.ts'
import { subscriptionLink } from '../lib/llm/subscription-provider.ts'
import { platformKey } from '../lib/llm/model-access.ts'
import { hermesSearchEnabled } from '../lib/search/hermes-search.ts'

// the row the store returns for a confirmed actor, or none; checked against the real schema in the last test
const actorDb = (email: string | null) => ({ get: async (sql: string) => { assert.match(sql, /email_verified_at IS NOT NULL/); return email === null ? undefined : { email } } }) as never
const personal = (id: string) => ({ actorId: id, tenantId: id })
const memberDb = (members: number) => ({ get: async () => ({ n: members }) }) as never

const plans = { HERMES_GATEWAY_URL: 'https://gateway.example.test', DAZL_HERMES_GATEWAY_TOKEN: 'token-for-test', DAZL_HERMES_SEARCH: '1', DAZL_CHATGPT_TEST_USERS: 'tenant-a,tenant-b' }

test('on plans, a listed test account searches and every other account is on the waiting list', async () => {
  assert.equal(hermesSearchEnabled(plans), true)
  assert.equal(await onWaitingList(memberDb(1), personal('tenant-a'), plans), false)
  assert.equal(await onWaitingList(memberDb(1), personal('tenant-b'), plans), false)
  assert.equal(await onWaitingList(memberDb(1), personal('tenant-c'), plans), true)
})

test('a listed workspace with an invited member is on the waiting list', async () => {
  assert.equal(await onWaitingList(memberDb(2), personal('tenant-a'), plans), true)
})

test('the subscription route requires the listed actor to be in their own workspace', async () => {
  assert.equal(await onWaitingList(memberDb(1), { actorId: 'tenant-c', tenantId: 'tenant-a' }, plans), true)
  assert.equal(await onWaitingList(memberDb(1), { actorId: 'tenant-a', tenantId: 'tenant-b' }, plans), true)
})

test('without the plan link nobody is on the waiting list', async () => {
  assert.equal(await onWaitingList(memberDb(1), personal('tenant-c'), { ...plans, DAZL_HERMES_SEARCH: '0' }), false)
})

test('a test list longer than three turns the plan route off for its accounts too', async () => {
  assert.equal(await onWaitingList(memberDb(1), personal('tenant-a'), { ...plans, DAZL_CHATGPT_TEST_USERS: 'tenant-a,b,c,d' }), true)
})

test('the api_key setting removes the plan link, opens the platform key path and lets in only who is invited', async () => {
  const keyed = { ...plans, DAZL_MODEL_ACCESS: 'api_key', DAZL_TRIAL_ANTHROPIC_KEY: 'platform-key-for-test' }
  assert.equal(subscriptionLink(keyed), null)
  assert.equal(hermesSearchEnabled(keyed), false, 'api-key mode never sends the hermes sentinel as an API key')
  assert.equal(await onWaitingList(actorDb('someone@customer-mail.com'), personal('tenant-c'), keyed), true, 'paid keys alone open the door to nobody')
  assert.deepEqual(platformKey(keyed), { vendor: 'anthropic', key: 'platform-key-for-test' })
})

test('on API keys, an invited person searches once their address is confirmed; * opens dazl to everyone', async () => {
  const env = { DAZL_MODEL_ACCESS: 'api_key', DAZL_EARLY_ACCESS_EMAILS: ' Ana@customer-mail.com, bo@customer-mail.com ' }
  assert.equal(await onWaitingList(actorDb('ana@customer-mail.com'), personal('a'), env), false)
  assert.equal(await onWaitingList(actorDb('ana@customer-mail.com.evil.test'), personal('a'), env), true)
  assert.equal(await onWaitingList(actorDb('eve@customer-mail.com'), personal('e'), env), true)
  assert.equal(await onWaitingList(actorDb(null), personal('a'), env), true, 'an address nobody confirmed is not invited')
  assert.equal(limitedToEarlyAccounts(env), true)
  const open = { ...env, DAZL_EARLY_ACCESS_EMAILS: '*' }
  assert.equal(await onWaitingList(actorDb('eve@customer-mail.com'), personal('e'), open), false)
  assert.equal(limitedToEarlyAccounts(open), false)
})

test('the invite list never lets a customer onto the operator\'s own plans', async () => {
  for (const list of ['someone@customer-mail.com', '*']) assert.equal(await onWaitingList(actorDb('someone@customer-mail.com'), personal('tenant-c'), { ...plans, DAZL_EARLY_ACCESS_EMAILS: list }), true)
})

test('with the setting off the platform key is never offered, even when one is configured', async () => {
  assert.equal(platformKey({ ...plans, DAZL_TRIAL_ANTHROPIC_KEY: 'platform-key-for-test' }), null)
})

test('the actor is read from the real store, and only when the address is confirmed', async () => {
  const raw = new Database(':memory:'); migrateAllSqlite(raw)
  const add = raw.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt, created_at, email_verified_at) VALUES (?, ?, 'n', 'b', 'x', 'y', 1, ?)")
  add.run('ok', 'ok@customer-mail.com', 1); add.run('not-yet', 'not-yet@customer-mail.com', null)
  const env = { DAZL_MODEL_ACCESS: 'api_key', DAZL_EARLY_ACCESS_EMAILS: 'ok@customer-mail.com,not-yet@customer-mail.com' }
  assert.equal(await onWaitingList(sqliteDb(raw), personal('ok'), env), false)
  assert.equal(await onWaitingList(sqliteDb(raw), personal('not-yet'), env), true)
  assert.equal(await onWaitingList(sqliteDb(raw), personal('nobody'), env), true)
})

// A route that starts a search wakes the runner. New ones land here without anyone remembering to add them.
test('every route a person can start a search from asks who is signed in first', () => {
  const api = path.join(import.meta.dirname, '../app/api')
  const starts = readdirSync(api, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('route.ts')).filter(f => /\bkickRunner\(/.test(readFileSync(path.join(api, f), 'utf8'))).sort()
  const elsewhere = ['internal/tick/route.ts', 'scan/status/route.ts'] // the scheduler (below), and a wake-up for a search that already exists
  assert.ok(starts.includes('scan/route.ts') && starts.includes('plays/[kind]/[id]/run/route.ts'), starts.join())
  for (const f of starts.filter(f => !elsewhere.includes(f))) assert.match(readFileSync(path.join(api, f), 'utf8'), /if \(await onWaitingList\(await getDb\(\), (?:r\.)?user\)\) return/, f)
})

test('a scheduled run on the operator\'s money waits for the invite; one on the account\'s own key does not', async () => {
  const now = 1_800_000_000, onKeys = { DAZL_MODEL_ACCESS: 'api_key' }
  assert.equal(await scheduledRunWaits(actorDb('eve@customer-mail.com'), 'e', false, onKeys), true)
  assert.equal(await scheduledRunWaits(actorDb('eve@customer-mail.com'), 'e', true, onKeys), false)
  assert.equal(await scheduledRunWaits(memberDb(1), 'tenant-c', true, plans), true, 'on the operator\'s plans an own key does not change who pays')
  assert.equal(await scheduledRunWaits(memberDb(1), 'tenant-a', false, plans), false)
  assert.equal(await scheduledRunWaits(memberDb(1), 'tenant-c', true, {}), false)

  const raw = new Database(':memory:'); migrateAllSqlite(raw); const db = sqliteDb(raw)
  raw.prepare("INSERT INTO tenant_llm_keys (tenant_id, vendor, ciphertext, last4, validated_at) VALUES ('tenant-c', 'anthropic', 'x', '1234', 1)").run()
  await createWatch(db, 'tenant-c', 'Roofers in Ohio', '{"summary":"s"}', null, now - 30 * 86400)
  await createMonitor(db, 'tenant-c', { query: 'Dental practices in Leeds hiring a practice manager' }, now - 30 * 86400)
  raw.prepare('UPDATE watches SET next_run_at = ?').run(now - 1); raw.prepare('UPDATE monitors SET next_run_at = ?').run(now - 1)
  const jobs = () => raw.prepare('SELECT count(*) AS n FROM scan_jobs').get()
  assert.deepEqual(await runDueWatches(db, { now, env: plans }), { ran: 0, paused: 0, skipped: 0 }, 'left due, not paused')
  assert.deepEqual(await runDueMonitors(db, { now, env: plans }), [])
  assert.deepEqual(jobs(), { n: 0 })
  assert.equal((await runDueMonitors(db, { now, env: {} })).length, 1, 'the same play runs once nobody is on the list')
})
