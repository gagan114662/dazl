// GetFoolish/dazl-qa#48: the public home page says "Open previous activity for its status" and links to the app's Home (/app).
// On 2026-12-08 that page said "Nothing yet in the last 30 days. Run your first play to find leads." and did not mention the
// search that had just failed. Home now lists the searches that did not finish, in the words Past scans uses for them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { unfinishedRuns } from '../lib/scan/unfinished-runs.ts'
import { SERVICE_UNAVAILABLE_COPY, outcomeOwnCopy, scanOutcome } from '../lib/scan/scan-outcome.ts'
import { compareActual } from '../lib/scan/price-estimate-view.ts'

const NOW = 1_796_755_000, DAY = 86400
// the walk account's run after the fix: the provider refused it, nothing recorded, the free search given back
const refused = { id: '79ffa9d7ef83188fe8e94c1e', status: 'failed', error: 'provider_rejected', created_at: NOW - 60, finished_at: NOW - 59, settled_usd: 0, spend_rows: 1, uncertain_usd: null, uncertain_steps: null, spend_usd: 0, trial_attempt_restored: true, funded_by: 'trial' }

test('#48 Home lists a search that did not finish, newest first, with its reason and where to open it', () => {
  const older = { ...refused, id: '9e163e15b06e37682386f8fd', created_at: NOW - 3 * DAY, finished_at: NOW - 3 * DAY }
  const runs = unfinishedRuns([older, refused, { id: 'd'.repeat(24), status: 'done', error: null, created_at: NOW - 10 }, { id: 'c'.repeat(24), status: 'failed', error: 'cancelled', created_at: NOW - 5 }], NOW - 30 * DAY)
  assert.deepEqual(runs, [
    { id: refused.id, at: NOW - 60, text: SERVICE_UNAVAILABLE_COPY, href: `/app/leads?job_id=${refused.id}`, retry: true },
    { id: older.id, at: NOW - 3 * DAY, text: SERVICE_UNAVAILABLE_COPY, href: `/app/leads?job_id=${older.id}`, retry: true },
  ], 'a finished search and one the person cancelled are not listed')
})

test('#48 a search older than the window, a running one and a malformed row are left out; at most three are listed', () => {
  assert.deepEqual(unfinishedRuns([{ ...refused, created_at: NOW - 31 * DAY }, { ...refused, status: 'running' }, null, 'x', { status: 'failed' }], NOW - 30 * DAY), [])
  assert.equal(unfinishedRuns(Array.from({ length: 5 }, (_, i) => ({ ...refused, id: String(i).repeat(24), created_at: NOW - i })), NOW - 30 * DAY).length, 3)
})

test('#48 another kind of failure is listed in the words Past scans uses, without the retry wording', () => {
  const [r] = unfinishedRuns([{ id: 'e'.repeat(24), status: 'failed', error: 'scan_timeout', created_at: NOW - 5 }], NOW - 30 * DAY)
  assert.deepEqual(r, { id: 'e'.repeat(24), at: NOW - 5, text: 'Stopped at its time limit - nothing was saved', href: `/app/leads?job_id=${'e'.repeat(24)}`, retry: false })
})

test('#48 the status payload carries the same sentence for the app page and for the public home page', () => {
  const o = scanOutcome(refused as never)
  assert.equal(o.service_unavailable, true)
  assert.equal(outcomeOwnCopy(JSON.parse(JSON.stringify(o))), SERVICE_UNAVAILABLE_COPY, 'one sentence, not the label and the sentence')
})

test('#48 the app page offers the retry and hides the cost line for a refused search; Home shows the list', () => {
  const leads = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
  assert.match(leads, /status === 'failed' && failedOwnCopy === SERVICE_UNAVAILABLE_COPY && <p[^>]*><button type="button"[^>]*data-testid="scan-retry"[^>]*onClick=\{\(\) => playBox\.current\?\.form\?\.requestSubmit\(\)\}>Try again</)
  assert.match(leads, /\(status === 'done' \|\| status === 'failed'\) && failedOwnCopy !== SERVICE_UNAVAILABLE_COPY && \(\s*<p[^>]*data-testid="scan-cost"/)
  const home = readFileSync(new URL('../app/app/home-results.tsx', import.meta.url), 'utf8')
  assert.match(home, /data-testid="unfinished-runs"/)
  assert.match(home, /unfinishedRuns\(/)
})

test('#48 the cost line of a run with nothing recorded per call never says "Actual model cost was not recorded ($0.00-$0.00)"', () => {
  const est = { total: { min: 0.25, max: 0.6 }, rows: [] }
  // the walk run as it was: one step held at $0.75, no per-call model record
  const held = compareActual(est as never, { inputTokens: null, outputTokens: null, tokensComplete: false, searches: 0, reservedUsd: 0.75, requests: 0, finalUsd: 0.75, finalHeldSteps: 1 } as never).summary
  assert.doesNotMatch(held, /not recorded|\$0\.00-\$0\.00/)
  assert.match(held, /^Final cost \$0\.75/)
})
