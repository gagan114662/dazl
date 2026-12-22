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
