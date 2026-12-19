import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { KEY_UNREADABLE_COPY, knownErrorCopy } from '../lib/error-copy.ts'

test('knownErrorCopy: key_unreadable maps to the friendly message, never the raw code', () => {
  const copy = knownErrorCopy('key_unreadable')
  assert.equal(copy, KEY_UNREADABLE_COPY)
  assert.match(copy!, /Try again later\./)
  assert.ok(!copy!.includes('key_unreadable'))
})

test('knownErrorCopy: shared codes map, context-specific and unknown codes return null', () => {
  assert.match(knownErrorCopy('key_rejected')!, /provider refused the request/)
  assert.match(knownErrorCopy('trial_key_invalid')!, /try again later/i)
  assert.match(knownErrorCopy('spend_limit')!, /spend limit.*nothing was charged/) // a money cap, never 'too many requests'
  assert.equal(knownErrorCopy('no_api_key'), null) // callers phrase this per surface
  assert.equal(knownErrorCopy('some_future_code'), null)
  assert.equal(knownErrorCopy(undefined), null)
  assert.equal(knownErrorCopy(42), null)
})

// Owner decision 2026-12-11/12: a failed search on Leads reads as one plain notice with a rerun of the same search
// (app/app/leads/failed-search.tsx, lib/plain-problem.ts); the recorded cause stays in the scan record and is not shown.
test('leads page: job-failed render never shows the raw code either', () => {
  const src = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
  const notice = readFileSync(new URL('../app/app/leads/failed-search.tsx', import.meta.url), 'utf8')
  // the page hands the notice the search and whether it stopped at its spending limit: never the error code
  assert.match(src, /status === 'failed' && <FailedSearch key=\{jobId\} jobId=\{jobId\} spendLimit=\{spendLimit\}\s+clarify=\{stopReason === 'buyer_intent_unresolved' && clarification\?\.job === jobId \? clarification\.query : undefined\} \/>/)
  assert.doesNotMatch(src, /\{jobError\}|jobError ===|\{s\.error\}/, 'the recorded code is never rendered or mapped to copy on the page')
  assert.match(notice, /function FailedSearch\(\{ jobId, spendLimit = false, clarify \}: \{ jobId: string; spendLimit\?: boolean; clarify\?: string \}\)/)
  assert.doesNotMatch(notice, /error|key_unreadable|[a-z]+_[a-z_]+/, 'no code-shaped word in the notice')
  assert.match(notice, /This search did not finish/)
})
