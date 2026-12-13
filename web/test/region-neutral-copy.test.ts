// Lane PLACES (order L): copy that every user in every country reads names no city of ours. The limits it describes are counted on the
// platform's UTC day (the shared free-search allowance) or the account's own time zone (the daily send cap), and it says which.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { unlimitedTrialDailyCap, type TrialBlock } from '../lib/trial-copy.ts'

test('the shared daily limit line names UTC, the clock it is counted on', () => {
  const line = unlimitedTrialDailyCap({ exempt: true } as TrialBlock)
  assert.equal(line, 'A shared daily limit still applies. It resets at midnight UTC.')
  assert.equal(unlimitedTrialDailyCap({ exempt: false } as TrialBlock), null)
  assert.equal(unlimitedTrialDailyCap({ exempt: true, blocked: 'global_daily_cap' } as TrialBlock), null)
})
test('the send-count line names the account\'s own time zone', () => {
  const panel = readFileSync(new URL('../app/app/settings/gmail-panel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /The count starts again at midnight in your account&apos;s time zone \(set under Account\)\./)
})
test('none of the touched copy sources names a city time', () => {
  for (const f of ['../lib/trial-copy.ts', '../app/app/settings/gmail-panel.tsx', '../lib/scan/progress.ts', '../lib/zero-result-reason.ts'])
    assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /Toronto|US and Canada|US or Canada|Ohio/, f)
})
