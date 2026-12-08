// #1728: a refused free-trial scan must not show money-left lines beside the refusal.
// Fo on prod: a domain_used refusal (402) rendered with "Free trial scans stop at $0.75." and
// "This run's limit: $0.75 ... $0.75 left" in the same panel — the money contradicts the block.
// The estimate panel that gated those lines on the verdict left with the Leads search form (GetFoolish/dazl-qa#6).
// What stays here is the copy function in price-estimate.ts: a runnable trial estimate still has its cap line.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { customerView } from '../lib/scan/price-estimate.ts'

test('#1728 a runnable trial estimate still gets its cap line from customerView', () => {
  const view = customerView({ rows: [], total: { min: 0, max: 0 }, assumptions: [], payer: 'trial', trial_scan_cap_usd: 0.75 })
  assert.ok(view.trial_cap_line && view.trial_cap_line.includes('0.75'), 'the line still exists — the panel gate, not the copy, hides it on a refusal')
})
