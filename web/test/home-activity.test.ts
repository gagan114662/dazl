import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import * as counts from '../lib/outreach/hold-words.ts'
import * as signals from '../lib/outreach/signal-label.ts'
import * as history from '../lib/scan/unfinished-runs.ts'

// Render the real panel and retry button without a browser, requests, or a running app.
const require = createRequire(import.meta.url)
function component(path: string, imports: Record<string, unknown>) {
  const source = readFileSync(new URL('../app/app/' + path, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    fileName: path, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  })
  const exports = {} as { default: ComponentType }
  vm.runInNewContext(outputText, { exports, require: (id: string) => imports[id] ?? require(id) })
  return exports
}
const button = component('leads/retry-search.tsx', { '@/lib/scan/waiting-list-copy': await import('../lib/scan/waiting-list-copy.ts') })
const empty = { since: 100, window_days: 30, tiles: { leads: 0, contacted: 0, replied: 0, interested: 0 }, by_signal: [], companies: 0, unnamed_leads: 0, latest_leads: [], latest_replies: [] }
const failure = (i: number) => ({ id: String(i).repeat(24), created_at: 100 + i, status: 'failed', query: 'Request ' + i, can_retry: true, error: 'provider_rejected' })
function render(jobs: unknown[] | 'failed' | null, results: unknown = empty, ready: unknown = { ready: 0, judged: 1 }) {
  const state = [results, ready, jobs]
  const panel = component('home-results.tsx', {
    react: { useState: () => [state.shift()], useEffect: () => {} },
    'next/link': { default: 'a' },
    './home-results.css': {},
    './leads/retry-search': button,
    '@/lib/outreach/hold-words': counts,
    '@/lib/outreach/signal-label': signals,
    '@/lib/scan/unfinished-runs': history,
  })
  return renderToStaticMarkup(createElement(panel.default))
}

test('Home prioritizes results and folds recent interruptions into one explanation, with one retry per request', () => {
  const html = render([failure(1), failure(3), failure(2)], {
    ...empty, tiles: { ...empty.tiles, contacted: 2, leads: 1 },
    latest_leads: [{ id: 'l', job_id: 'a'.repeat(24), company: 'Example Offices', created_at: 104 }],
  })
  assert.match(html, /tile-contacted.*latest-leads.*Example Offices.*<details[^>]*data-testid="unfinished-runs"/)
  assert.doesNotMatch(html, /<details[^>]*\bopen\b|provider_rejected|Try again\s*Try again/)
  assert.match(html, /<summary>.*3 recent searches didn’t finish.*<\/summary>/)
  assert.equal(html.match(/A problem interrupted/g)?.length, 1)
  assert.equal(html.match(/Try again/g)?.length, 3)
  const rows = html.slice(html.indexOf('<details')).match(/<li\b.*?<\/li>/g)
  assert.equal(rows?.length, 3)
  rows?.forEach((row, i) => {
    assert.ok(row.includes('Request ' + (3 - i)))
    assert.match(row, /<time dateTime="[^"]+"/i)
    assert.equal(row.match(/<button\b/g)?.length, 1)
    assert.match(row, /data-testid="unfinished-rerun">Try again<\/button>/)
  })
})

// #2124: a search that stopped with a lost step's cost was not charged to the person, so it gets Try again like any other failure.
test('#2124 Spending limits lead to support, missing requests to read-only review, and an uncertain cost to Try again', () => {
  const html = render([
    { ...failure(1), error: 'spend_refused', stop_refusal_reason: 'scan_spend_cap' },
    { ...failure(2), error: 'accounting_uncertain', query: '<script>test</script>' },
    { ...failure(3), query: null },
  ])
  assert.doesNotMatch(html, /accounting_uncertain|<script>|tile-/)
  assert.match(html, /&lt;script&gt;test&lt;\/script&gt;.*data-testid="unfinished-rerun">Try again<\/button>/)
  assert.equal(html.match(/<button\b/g)?.length, 1)
  assert.equal(html.match(/spending limit\./g)?.length, 1)
  assert.equal(html.match(/href="mailto:support@dazl.ai\?/g)?.length, 1)
  assert.ok(html.includes(`href="/app/leads?job_id=${failure(3).id}"`))
  assert.equal(html.match(/data-testid="unfinished-review"/g)?.length, 1)
})

test('Home requires the server\'s Try again flag and never infers it from private text', () => {
  const html = render([
    { ...failure(1), can_retry: false },
    { ...failure(2), can_retry: undefined, seller: 'private legacy seller', offer: 'private offer' },
    { ...failure(3), can_retry: 'true' },
  ])
  assert.doesNotMatch(html, /<button|Try again|private legacy seller|private offer/)
  assert.equal(html.match(/data-testid="unfinished-review"/g)?.length, 3)
  for (const i of [1, 2, 3]) assert.ok(html.includes(`href="/app/leads?job_id=${failure(i).id}"`))
  assert.match(html, />Review the original search before starting another\.<\/p>/, 'a request is shown, so the reason is not that it is missing')
  assert.doesNotMatch(html, /without (its|their) request/)
})

test('#2124 Home keeps eligible searches retryable, an unrecorded cost included, and says why one saved without its request is not', () => {
  const html = render([failure(1), { ...failure(2), query: null, can_retry: false }, { ...failure(3), error: 'accounting_failed' }])
  assert.equal(html.match(/data-testid="unfinished-rerun"/g)?.length, 2)
  assert.equal(html.match(/data-testid="unfinished-review"/g)?.length, 1)
  assert.ok(html.includes(`href="/app/leads?job_id=${failure(2).id}"`))
  assert.match(html, />This search was saved without its request, so it can’t run again\. Review it, then start a new search\.<\/p>/)
  assert.doesNotMatch(html, /Retry is unavailable/)
  const two = render([{ ...failure(1), query: null, can_retry: false }, { ...failure(2), query: '', can_retry: false }])
  assert.match(two, />These searches were saved without their requests, so they can’t run again\. Review them, then start a new search\.<\/p>/)
})

test('An empty workspace, cancellations and old failures stay quiet', () => {
  assert.equal(render([{ ...failure(1), error: 'cancelled' }, { ...failure(2), created_at: 99 }]), '')
  assert.equal(render(null), '')
})

test('An empty Home reports an unread search history instead of treating it as empty', () => {
  const html = render('failed')
  assert.match(html, /data-testid="history-unread"/)
  assert.match(html, /Recent search history could not be loaded\. Refresh to retry\./)
  assert.doesNotMatch(html, /data-testid="home-results"/)
})

test('latest leads show readiness only for the exact checked lead and search, and reply status stays distinct', () => {
  const job = 'a'.repeat(24)
  const rows = ['a', 'b', 'c'].map(id => ({ id, job_id: job, company: 'Same name', created_at: 101 }))
  const html = render([], {
    ...empty, tiles: { leads: 3, contacted: 1, replied: 1, interested: 1 },
    latest_leads: rows, latest_replies: [{ thread_id: 'r', company: 'Another firm', classification: 'positive', received_at: 104 }],
  }, { ready: 2, judged: 3, scans: [{ job_id: job, ready: 2 }], companies: [
    { lead_id: 'a', job_id: job, ready: true },
    { lead_id: 'b', job_id: job, ready: false },
    { lead_id: 'c', job_id: 'b'.repeat(24), ready: true },
  ] })
  const leads = html.match(/data-testid="latest-leads">(.*?)<\/ul>/)?.[1].match(/<li>.*?<\/li>/g) ?? []
  assert.equal(leads.length, 3)
  assert.match(leads[0], />Ready<\/span>/)
  for (const row of leads.slice(1)) assert.doesNotMatch(row, />Ready<\/span>/)
  for (const row of leads) {
    assert.ok(row.includes(`href="/app/leads?job_id=${job}"`))
    assert.match(row, /<time [^>]+>Added /)
  }
  assert.match(html, /data-testid="latest-replies">.*href="\/app\/inbox\?status=all".*Another firm.*Interested.*<time [^>]+>Received /)
  assert.match(html, /Each company counts once across all searches in the last 30 days/)
})

test('a partial ready check with no ready leads retains the coverage warning and duplicate boundary without a zero tile', () => {
  const html = render([], {
    ...empty, tiles: { ...empty.tiles, leads: 4 },
    latest_leads: [{ id: 'a', job_id: 'b'.repeat(24), company: 'Example Offices', created_at: 104 }],
  }, { ready: 0, judged: 2, capped: true, leads_checked: 2, leads_in_window: 4 })
  assert.doesNotMatch(html, /tile-ready|>Ready<\/span>/)
  assert.match(html, /data-testid="ready-partial">First 2 of 4 leads checked, newest scans first/)
  assert.match(html, /href="\/app\/leads\/checked">View checked leads/)
  assert.match(html, /4 found, counting a company once for each search that found it/)
})

test('#2124 Home explains a result save failure and links to the original search without a retry', () => {
  const row = { ...failure(1), error: 'discovery_save_failed', query: 'dentists in Oakville', lead_count: 2 }
  const html = render([row])
  assert.match(html, /search ran.*save/i)
  assert.match(html, /review any companies/i)
  assert.match(html, new RegExp('/app/leads[?]job_id=' + row.id))
  assert.doesNotMatch(html, /unfinished-rerun|Try again|spending limit|uncertain|discovery_save_failed/i)
  assert.equal(history.unfinishedRuns([row], 0)[0].retry, false)
  assert.equal(render([row, failure(2)]).match(/data-testid="unfinished-rerun"/g)?.length, 1)
})
