// Intent (task brief, 2026-12-21): while searches run on the operator's plans only the listed test accounts may search, the rest
// see a waiting list, and one setting (DAZL_MODEL_ACCESS=api_key) moves everything to API keys.
import assert from 'node:assert/strict'
import test from 'node:test'
import { onWaitingList } from '../lib/scan/waiting-list.ts'
import { subscriptionLink } from '../lib/llm/subscription-provider.ts'
import { platformKey } from '../lib/llm/model-access.ts'
import { hermesSearchEnabled } from '../lib/search/hermes-search.ts'

const memberDb = (members: number) => ({ get: async () => ({ n: members }) }) as never

const plans = { HERMES_GATEWAY_URL: 'https://gateway.example.test', DAZL_HERMES_GATEWAY_TOKEN: 'token-for-test', DAZL_HERMES_SEARCH: '1', DAZL_CHATGPT_TEST_USERS: 'tenant-a,tenant-b' }

test('on plans, a listed test account searches and every other account is on the waiting list', async () => {
  assert.equal(hermesSearchEnabled(plans), true)
  assert.equal(await onWaitingList(memberDb(1), 'tenant-a', plans), false)
  assert.equal(await onWaitingList(memberDb(1), 'tenant-b', plans), false)
  assert.equal(await onWaitingList(memberDb(1), 'tenant-c', plans), true)
})

test('a listed workspace with an invited member is on the waiting list', async () => {
  assert.equal(await onWaitingList(memberDb(2), 'tenant-a', plans), true)
})

test('without the plan link nobody is on the waiting list', async () => {
  assert.equal(await onWaitingList(memberDb(1), 'tenant-c', { ...plans, DAZL_HERMES_SEARCH: '0' }), false)
})

test('a test list longer than three turns the plan route off for its accounts too', async () => {
  assert.equal(await onWaitingList(memberDb(1), 'tenant-a', { ...plans, DAZL_CHATGPT_TEST_USERS: 'tenant-a,b,c,d' }), true)
})

test('the api_key setting removes the plan link and the waiting list, and opens the platform key path', async () => {
  const keyed = { ...plans, DAZL_MODEL_ACCESS: 'api_key', DAZL_TRIAL_ANTHROPIC_KEY: 'platform-key-for-test' }
  assert.equal(subscriptionLink(keyed), null)
  assert.equal(hermesSearchEnabled(keyed), false, 'api-key mode never sends the hermes sentinel as an API key')
  assert.equal(await onWaitingList(memberDb(1), 'tenant-c', keyed), false)
  assert.deepEqual(platformKey(keyed), { vendor: 'anthropic', key: 'platform-key-for-test' })
})

test('with the setting off the platform key is never offered, even when one is configured', async () => {
  assert.equal(platformKey({ ...plans, DAZL_TRIAL_ANTHROPIC_KEY: 'platform-key-for-test' }), null)
})
