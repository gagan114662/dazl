import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { plainRun, SPEND_LIMIT, SEARCH_PROBLEM } from '../lib/plain-problem.ts'
import { runStatus } from '../lib/run-status.ts'
import { scanOutcome, type ScanRecord } from '../lib/scan/scan-outcome.ts'
import { journey } from '../lib/journey.ts'
import { unfinishedRuns } from '../lib/scan/unfinished-runs.ts'
import { reportScanFailure, setScanFailureReporter } from '../lib/scan/failure-report.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'

const MAIL = 'mailto:support@dazl.ai?subject=Raise%20my%20search%20spending%20limit'
const id = 'a'.repeat(24)
const capped = { id, status: 'failed', error: 'spend_refused', stop_refusal_reason: 'scan_spend_cap', created_at: 100, query: 'q', lead_count: 1 } as unknown as ScanRecord
const unknown = { ...capped, stop_refusal_reason: null, lead_count: 0 } as unknown as ScanRecord

test('a search that stopped at its spending limit says so in plain words and points at where the limit is raised', () => {
  assert.equal(SPEND_LIMIT, 'This search hit its spending limit. Contact us to raise it.')
  const run = plainRun(runStatus(scanOutcome(capped), 1))
  assert.equal(run.label, SPEND_LIMIT); assert.equal(run.detail, null)
  assert.equal(run.next?.text, 'Contact us'); assert.match(run.next!.href, /^mailto:support@dazl\.ai\?subject=/)
  assert.doesNotMatch(JSON.stringify(run), /settings/i)
  assert.doesNotMatch(JSON.stringify(run), /refused|paid step|crash|error/i)
})

test('a refusal with no recorded limit is still only the plain problem with a rerun, never a claim about a limit', () => {
  const run = plainRun(runStatus(scanOutcome(unknown), 0))
  assert.equal(run.label, SEARCH_PROBLEM); assert.equal(run.next?.rerun, true)
})

test('Home says the same: the journey line and the unfinished list', () => {
  const j = journey({ profile: { sells: 'bread', website: '', buyer: null }, jobs: [capped], leads: null, drafts: null } as never)
  assert.equal(j.line, SPEND_LIMIT); assert.deepEqual(j.action, { label: 'Contact us', href: MAIL })
  assert.deepEqual(unfinishedRuns([capped], 0), [{ id, at: 100, text: SPEND_LIMIT, href: MAIL, retry: false }])
  assert.deepEqual(unfinishedRuns([unknown], 0), [{ id, at: 100, text: SEARCH_PROBLEM, href: `/app/leads?job_id=${id}`, retry: true }])
  const box = fs.readFileSync(new URL('../app/app/leads/failed-search.tsx', import.meta.url), 'utf8')
  assert.match(box, /data-reason="spend-limit"/); assert.match(box, /\{SPEND_LIMIT\}/)
})

test('the spending limit stopping a search pages nobody; any other refusal is still reported', () => {
  const sent: string[] = []
  const restore = setScanFailureReporter(e => { sent.push(e.code) })
  try {
    assert.equal(reportScanFailure({ id: 'b'.repeat(24), attempts: 1 }, 'spend_refused', new SpendRefused('scan_spend_cap')), false)
    assert.deepEqual(sent, [])
    assert.equal(reportScanFailure({ id: 'c'.repeat(24), attempts: 1 }, 'spend_refused', new SpendRefused('something_else')), true)
    assert.equal(sent.length, 1)
  } finally { restore() }
})
