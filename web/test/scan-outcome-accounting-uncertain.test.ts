import test from 'node:test'
import assert from 'node:assert/strict'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'

// #1157 line 3: an accounting_uncertain stop gives a definite answer, and on a free scan that the free-scan count was not used
// (lib/billing/trial-budget.ts releasedBeforeCost gives the attempt back). #2124: the definite answer is that the person was not charged.

test('#1157 AC-1: a free (trial) scan stopped as accounting_uncertain says the free scan was not used up', () => {
  for (const failed_sources of [undefined, ['search:tinyfish']]) {
    const o = scanOutcome({ id: 'j', status: 'failed', error: 'accounting_uncertain', funded_by: 'trial', trial_attempt_restored: true, failed_sources } as never)
    assert.match(o.detail ?? '', /it didn't use a free search\./)
  }
})

test('#1157 AC-2 #2124: an accounting_uncertain stop gives a definite answer: the person was not charged for the failed search', () => {
  for (const [funded_by, said] of [['trial', /You weren't charged\./], ['user', /dazl didn't charge you for this search\./]] as const) {
    const o = scanOutcome({ id: 'j', status: 'failed', error: 'accounting_uncertain', funded_by } as never)
    assert.match(o.detail ?? '', said)
    assert.doesNotMatch(o.detail ?? '', /cannot tell|may (already )?have been billed|counted as billed/)
  }
})

test('#1157 AC-3: a scan on your own AI key makes no free-scan claim', () => {
  const o = scanOutcome({ id: 'j', status: 'failed', error: 'accounting_uncertain', funded_by: 'user' } as never)
  assert.doesNotMatch(o.detail ?? '', /free scan/i)
})
