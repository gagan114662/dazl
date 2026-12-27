import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { searchCapByUser } from '../lib/scan/search-cap.ts'

test('a named account gets its own per-search ceiling; nobody else does', () => {
  const env = { DAZL_SEARCH_CAP_USD_BY_USER: 'acct-qa:15, acct-b:5' }
  assert.equal(searchCapByUser('acct-qa', env), 15)
  assert.equal(searchCapByUser('acct-b', env), 5)
  assert.equal(searchCapByUser('acct-other', env), null)
  assert.equal(searchCapByUser('acct-qa', {}), null)
})

test('a wildcard, a missing, zero, negative, non-numeric or absurd amount never lifts anything', () => {
  for (const v of ['*:15', 'acct-qa', 'acct-qa:', 'acct-qa:0', 'acct-qa:-3', 'acct-qa:lots', 'acct-qa:1000', 'acct-qa:15:extra', 'acct-qa:Infinity'])
    assert.equal(searchCapByUser('acct-qa', { DAZL_SEARCH_CAP_USD_BY_USER: v }), null, v)
  assert.equal(searchCapByUser('*', { DAZL_SEARCH_CAP_USD_BY_USER: '*:15' }), null)
})

test('the search uses that ceiling in place of the standard one, and the operator-named unlimited account is unchanged', () => {
  const runner = fs.readFileSync(new URL('../lib/scan/runner.ts', import.meta.url), 'utf8')
  assert.match(runner, /const modelReserve = searchReserveUsd\(job, Math\.min\(capRoom \+ prior\.cashHeldUsd, guardRoom\)\)/)
  assert.match(runner, /\? Infinity : searchCapByUser\(job\.user_id\) \?\? Math\.min\(DISCOVER_MAX_USD, modelReserve \* 0\.8\)/)
  assert.match(runner, /const maxUsd = modelCeiling - prior\.modelUsd/)
})
