// #1122 copy bug (1): the Leads page's cost line said "per lead ... across N leads" with N = the scan's verified counter,
// which still counts leads the final checks hold off the page; N is now the leads the page shows. (Part (2), the
// "Review profile first" offer choice, left with the Leads search form: GetFoolish/dazl-qa#6.)
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { costPerShownLead } from '../lib/scan/cost-per-verification-pass.ts'

const page = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')

test('#1122 (1) through the real GET /api/leads: the cost line counts the leads shown, never held ones', () => {
  const env = { ...process.env } as NodeJS.ProcessEnv
  delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/scan-route-loader.mjs', '--test', './test/helpers/cost-shown-leads-1122-runtime.mts'], { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 90000 })
  assert.equal(r.error, undefined)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /# pass 2/)
})

test('#1122 (1) costPerShownLead: running, unrecorded cost and zero shown stay named, never 0 or a made-up ratio', () => {
  const ready = [{ review_reason: null }, { review_reason: null }]
  assert.equal(costPerShownLead({ model_usd: 0.2, scanEnded: false, leads: ready, showSeen: false, leadsRead: true })?.unavailable, 'scan still running')
  assert.equal(costPerShownLead({ model_usd: null, scanEnded: true, leads: ready, showSeen: false, leadsRead: true })?.unavailable, 'model cost not recorded')
  const ok = costPerShownLead({ model_usd: 0.2, scanEnded: true, leads: [...ready, { review_reason: 'no_sales_hiring_evidence' }], showSeen: false, leadsRead: true })!
  assert.equal(ok.shown, 2); assert.equal(ok.usd_per_lead, 0.1)
  // a list the page could not read gives no line at all: never "no leads shown", never a hedge in its place
  assert.equal(costPerShownLead({ model_usd: 0.2, scanEnded: true, leads: [], showSeen: false, leadsRead: false }), null)
})

test('#1122 (1) the page renders the shown-lead count, not the verified counter', () => {
  assert.match(page, /costPerShownLead\(\{ model_usd: cost\?\.actual\?\.model_usd \?\? null, scanEnded: status === 'done' \|\| status === 'failed', leads: readyCandidates, showSeen, leadsRead: currentView !== null \}\)/)
  assert.match(page, /visibleReadyLeads\(readyCandidates, showSeen\)/)
  assert.match(page, /const readyCandidates = leads\.filter\(l => !unconfirmedIds\.has\(l\.id\)\)/)
  // PM 2026-11-22 (changed): no per-lead line at all when the model cost is not known
  assert.match(page, /\{cost\?\.per_verification_pass && perLead && perLead\.unavailable !== 'model cost not recorded' && \(status === 'done' \|\| status === 'failed'\) && \(/)
  // no hedge text for an unread list: none in the cost function's strings, none in the per-lead line
  assert.doesNotMatch(readFileSync(new URL('../lib/scan/cost-per-verification-pass.ts', import.meta.url), 'utf8'), /['"`][^'"`\n]*not read[^'"`\n]*['"`]/)
  const line = page.slice(page.indexOf('data-testid="scan-cost-per-pass"'), page.indexOf('</p>', page.indexOf('data-testid="scan-cost-per-pass"')))
  assert.doesNotMatch(line, /not read/)
  assert.doesNotMatch(page, /across \{cost\.per_verification_pass\.verified\}/)
  assert.match(page, /across \{perLead\.shown\} \{perLead\.shown === 1 \? 'lead' : 'leads'\} shown\./)
})
