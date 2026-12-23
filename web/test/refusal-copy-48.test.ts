// GetFoolish/dazl-qa#48, review of PR #2194 (items 4, 5 and 8): what a person reads after a search that was refused before it ran
// depends on what they can do about it, and the retry sends the failed search's own request.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { outcomeOwnCopy, scanOutcome, SERVICE_UNAVAILABLE_COPY, type ScanRecord } from '../lib/scan/scan-outcome.ts'
import { outcomeInputs } from '../lib/scan/progress.ts'
import { refusalKind } from '../lib/llm/provider-refusal.ts'
import Database from 'better-sqlite3'
import { retrySearchBody } from '../lib/scan/retry-same-search.ts'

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
const failedNotice = readFileSync(new URL('../app/app/leads/failed-search.tsx', import.meta.url), 'utf8')
// Render the real notice and its retry button without a browser, requests, or a running app (as test/home-activity.test.ts does).
const require = createRequire(import.meta.url)
function component(path: string, imports: Record<string, unknown>) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../app/app/' + path, import.meta.url), 'utf8'), {
    fileName: path, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  })
  const exports = {} as { default: ComponentType<{ jobId: string }> }
  vm.runInNewContext(outputText, { exports, require: (id: string) => imports[id] ?? require(id) })
  return exports.default
}
// Owner decision 2026-12-11 (#2197): on Leads a search that did not finish reads as one plain notice with "Try again", which runs
// the same search on the server (app/app/leads/failed-search.tsx, POST /api/scan/retry). The per-cause sentences the page used to
// write are gone on purpose. #2124: a failed search is not charged to the person, so a step whose cost was lost no longer stops
// the retry; dazl itself still never runs it again on its own.
test('#48 #2124: a search that did not finish reads as one plain notice, and Try again runs the same search whatever stopped it', async () => {
  const FailedSearch = component('leads/failed-search.tsx', { './retry-search': { default: component('leads/retry-search.tsx', { '@/lib/scan/waiting-list-copy': await import('../lib/scan/waiting-list-copy.ts') }) }, '@/lib/plain-problem': await import('../lib/plain-problem.ts') })
  const html = renderToStaticMarkup(createElement(FailedSearch, { jobId: 'a'.repeat(24) }))
  assert.match(html, /<h2[^>]*>This search did not finish<\/h2>.*<button[^>]*>Try again<\/button>/)
  assert.doesNotMatch(html, /counted as billed|interrupted while a paid step|charged/i)
  const db = new Database(':memory:')
  db.exec('CREATE TABLE scan_jobs (id TEXT, user_id TEXT, status TEXT, error TEXT, query TEXT, offer TEXT, seller TEXT)')
  const add = db.prepare("INSERT INTO scan_jobs VALUES (?, 'tenant', 'failed', ?, 'owners opening a second site', 'booking software', NULL)")
  const UNSURE = 'a'.repeat(24), REFUSED = 'b'.repeat(24)
  add.run(UNSURE, 'accounting_uncertain'); add.run(REFUSED, 'provider_rejected')
  for (const id of [UNSURE, REFUSED]) assert.deepEqual(await retrySearchBody(db, 'tenant', id), { query: 'owners opening a second site', offer: 'booking software' })
  assert.equal(await retrySearchBody(db, 'someone-else', REFUSED), null, 'another workspace cannot rerun this search')
  db.close()
})

// PR #2191 removed the app's big search form and its run(). Since #2197 the failure notice has a "Try again" that asks the server to
// run the failed search's own saved request (never something typed on this page), so the old client-side retry stays gone.
test('#48 review: only the original job and an explicit clarification can be submitted; the key case links to Settings', () => {
  assert.doesNotMatch(client, /scan-retry|failedBrief|requestSubmit/)
  assert.match(readFileSync(new URL('../app/app/leads/retry-search.tsx', import.meta.url), 'utf8'), /body:JSON\.stringify\(\{job_id:jobId, revised_query:revision\}\)/, 'the only editable field is an explicit revision of the search wording')
  assert.match(client, /failedRefusal === 'own_key' && <p[^>]*><a[^>]*href="\/app\/settings"[^>]*data-testid="scan-refused-key"/)
})

// The Leads page no longer writes a sentence per failure cause (#2197), so there is no rate-limit sentence on it to get wrong.
test('#48 second review: the rate-limit sentence does not say a refused request stays counted, because a proven refusal is given back', () => {
  assert.doesNotMatch(client, /jobError === '/, 'no per-cause sentence on the page')
  assert.doesNotMatch(client + failedNotice, /stays counted|does not claim/)
  assert.doesNotMatch(failedNotice, /rate.limit|too busy/i, 'the notice names no cause')
})

test('#1727: Try again tells an account on the waiting list the real reason, not to ask for permission', () => {
  const source = readFileSync(new URL('../app/app/leads/retry-search.tsx', import.meta.url), 'utf8')
  const waiting = source.indexOf("reason === 'waiting_list'"), permission = source.indexOf('status === 403')
  assert.ok(waiting > 0 && waiting < permission, 'the scan route answers 403 for both, so the reason is read first')
})
