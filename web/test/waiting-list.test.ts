// Intent (task brief, 2026-12-21): while searches run on the operator's plans only the listed test accounts may search, the rest
// see a waiting list, and one setting (DAZL_MODEL_ACCESS=api_key) moves everything to API keys.
import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { limitedToEarlyAccounts, onWaitingList } from '../lib/scan/waiting-list.ts'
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
