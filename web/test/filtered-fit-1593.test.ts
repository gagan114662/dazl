import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { filteredFitReport } from '../lib/scan/filtered-fit.ts'

const reports = JSON.parse(readFileSync(new URL('./fixtures/scan-runs/london-blocked-site.json', import.meta.url), 'utf8')) as unknown[]

test('#1593 does not claim older reports recorded fit exclusions', () => {
  assert.equal(filteredFitReport(reports[0]), null)
})
