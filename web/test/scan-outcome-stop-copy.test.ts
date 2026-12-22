import test from 'node:test'
import assert from 'node:assert/strict'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'

// Every stop that leaves a paid step possibly billed to dazl says: no automatic retry. #2124: a failed search is never
// charged to the person, so it says so and offers the same search again.
for (const error of ['accounting_failed', 'accounting_uncertain', 'provider_rate_limited', 'provider_rejected']) {
  test(`stop copy #2124: ${error} says dazl did not retry, that the person was not charged, and offers Try again`, () => {
    const o = scanOutcome({ id: 'j', status: 'failed', error, funded_by: 'user' } as never)
    assert.equal(o.kind, 'stopped')
    assert.match(o.detail ?? '', /did not (retry|run that step again)/)
    assert.match(o.detail ?? '', /dazl didn't charge you for this search\./)
    assert.doesNotMatch(o.detail ?? '', /may be charged again|stays? counted/)
    assert.deepEqual(o.next, { text: 'Try again', href: '/app/leads', rerun: true })
  })
}

// A refusal that asks for a change first keeps that step after paid steps ran (lib/scan/scan-outcome.ts: steps that ask for a
// change first never carry rerun); running the same request again would only meet the same refusal.
test('stop copy #2124: a provider refusal after paid steps keeps the step its refusal asks for', () => {
  const at = (provider_refusal: string, funded_by = 'user') => scanOutcome({ id: 'j', status: 'failed', error: 'provider_rejected', provider_refusal, funded_by, spend_usd: 0.31 } as never)
  assert.deepEqual(at('request').next, { text: 'Change the search', href: '/app/leads' })
  assert.deepEqual(at('own_key_credit').next, { text: 'Open Settings', href: '/app/settings' })
  assert.deepEqual(at('own_key', 'trial').next, { text: 'Try again', href: '/app/leads', rerun: true })
  assert.match(at('request').detail ?? '', /dazl didn't charge you for this search\./)
})
