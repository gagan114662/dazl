// GetFoolish/dazl-qa#48, review of PR #2194 (items 4, 5 and 8): what a person reads after a search that was refused before it ran
// depends on what they can do about it, and the retry sends the failed search's own request.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { outcomeOwnCopy, scanOutcome, SERVICE_UNAVAILABLE_COPY, type ScanRecord } from '../lib/scan/scan-outcome.ts'
import { outcomeInputs } from '../lib/scan/progress.ts'
import { refusalKind } from '../lib/llm/provider-refusal.ts'

const refused = (extra: Partial<ScanRecord>): ScanRecord => ({ id: 'j', status: 'failed', error: 'provider_rejected', settled_usd: 0, spend_rows: 1, spend_usd: 0, ...extra } as ScanRecord)
const INTERNAL = /counted as billed|paid step|reserved for it|accounting|provider|dazl did not/i

test('#48 review: which of the three texts a refusal gets is decided from the class and whose key it was', () => {
  assert.equal(refusalKind('request_rejected', true), 'request')
  assert.equal(refusalKind('request_rejected', false), 'request')
  assert.equal(refusalKind('out_of_credit', true), 'service')
  assert.equal(refusalKind('key_rejected', true), 'service')
  assert.equal(refusalKind('out_of_credit', false), 'own_key_credit')
  assert.equal(refusalKind('key_rejected', false), 'own_key')
  for (const c of ['rate_limited', 'overloaded', 'uncertain', 'ok'] as const) assert.equal(refusalKind(c, false), null, c)
  // the run report's stop block carries it to every reader; an unknown word in a saved report is ignored
  assert.equal(outcomeInputs({ stop: { code: 'provider_rejected', spend_refusal_reason: null, provider_refusal: 'request' } }, [], 'failed').provider_refusal, 'request')
  assert.equal(outcomeInputs({ stop: { code: 'provider_rejected', spend_refusal_reason: null, provider_refusal: 'nonsense' } }, [], 'failed').provider_refusal, undefined)
  assert.equal(outcomeInputs({}, [], 'failed').provider_refusal, undefined)
})

test('#48 review: service trouble, the customer\'s own key and a request that can never run each read differently', () => {
  const service = scanOutcome(refused({ provider_refusal: 'service', funded_by: 'trial' }))
  assert.equal(service.detail, SERVICE_UNAVAILABLE_COPY)
  assert.deepEqual(service.next, { text: 'Try again', href: '/app/leads', rerun: true })
  assert.equal(service.refusal, 'service')
  // not recorded (rows from before this change, and the corrected runs): the service sentence, as before
  assert.equal(scanOutcome(refused({})).detail, SERVICE_UNAVAILABLE_COPY)

  const request = scanOutcome(refused({ provider_refusal: 'request', funded_by: 'trial' }))
  assert.equal(request.detail, 'We could not run this search as written. Nothing was used from your allowance. Shorten or change the description and try again.')
  assert.equal(request.refusal, 'request')
  assert.doesNotMatch(request.detail!, /temporarily unavailable|few minutes/)
  assert.equal(scanOutcome(refused({ provider_refusal: 'request' })).detail, request.detail, 'the same on the workspace\'s own key')

  const key = scanOutcome(refused({ provider_refusal: 'own_key' })), credit = scanOutcome(refused({ provider_refusal: 'own_key_credit' }))
  assert.equal(key.detail, 'The AI account connected to this workspace refused this search, so it did not run. Check the connection in Settings, then search again.')
  assert.equal(credit.detail, 'The AI account connected to this workspace is out of credit, so this search did not run. Add credit to that account or change it in Settings, then search again.')
  for (const o of [key, credit]) {
    assert.deepEqual(o.next, { text: 'Open Settings', href: '/app/settings' })
    assert.equal(o.refusal, 'own_key')
    assert.doesNotMatch(o.detail!, /temporarily unavailable|few minutes/)
  }
  // a 401 / 403 on the workspace's own key ends key_rejected: the same words when the refusal was recorded, the old neutral ones when not
  const rejected = scanOutcome({ id: 'j', status: 'failed', error: 'key_rejected', provider_refusal: 'own_key' } as ScanRecord)
  assert.equal(rejected.detail, key.detail)
  assert.equal(scanOutcome({ id: 'j', status: 'failed', error: 'key_rejected' } as ScanRecord).label, 'Failed - the AI provider refused a request')
  // a job known to be on the free search never gets the own-key words, whatever was recorded
  assert.equal(scanOutcome(refused({ provider_refusal: 'own_key', funded_by: 'trial' })).detail, SERVICE_UNAVAILABLE_COPY)
  for (const o of [service, request, key, credit]) {
    assert.equal(outcomeOwnCopy(o), o.detail, 'the current-search view shows the sentence as it is')
    assert.ok(!INTERNAL.test(`${o.label} ${o.detail}`), `${o.label} | ${o.detail}`)
  }
  // anything still counted keeps the counted wording
  assert.equal(scanOutcome(refused({ provider_refusal: 'request', spend_usd: 0.03 })).refusal, undefined)
})

const client = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
test('#48 review: a search that truly may have used something says so in one plain sentence', () => {
  assert.ok(client.includes("jobError === 'accounting_uncertain' ? 'This search stopped partway. It may have used part of your allowance, so we have counted it. No leads were saved.'"))
  assert.doesNotMatch(client, /counted as billed|interrupted while a paid step/)
})

// PR #2191 removed the app's big search form and its run(); the small Leads box needs "what you sell" as well, which a failed
// search's status does not carry. So there is no one-click retry here: the sentence says to try again, and the box is on the page.
test('#48 review: no retry control that would send something other than the failed search; the key case links to Settings', () => {
  assert.doesNotMatch(client, /scan-retry|failedBrief|requestSubmit/)
  assert.match(client, /failedRefusal === 'own_key' && <p[^>]*><a[^>]*href="\/app\/settings"[^>]*data-testid="scan-refused-key"/)
})

test('#48 second review: the rate-limit sentence does not say a refused request stays counted, because a proven refusal is given back', () => {
  const text = /jobError === 'provider_rate_limited' \? '([^']*)'/.exec(client)?.[1] ?? ''
  assert.equal(text, 'The search service was too busy to take this search, and it was not sent again automatically. A request that was refused before it ran used nothing from your allowance; anything that did run has been counted. No leads were saved. Try again in a few minutes.')
  assert.doesNotMatch(text, /stays counted|does not claim/)
})
