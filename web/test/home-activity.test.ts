import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import * as counts from '../lib/outreach/hold-words.ts'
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
const button = component('leads/retry-search.tsx', {})
const empty = { since: 100, window_days: 30, tiles: { leads: 0, contacted: 0, replied: 0, interested: 0 }, latest_leads: [], latest_replies: [] }
const failure = (i: number) => ({ id: String(i).repeat(24), created_at: 100 + i, status: 'failed', query: 'Request ' + i, error: 'provider_rejected' })
function render(jobs: unknown[], results: unknown = empty) {
  const state = [results, { ready: 0, judged: 1 }, jobs]
  const panel = component('home-results.tsx', {
    react: { useState: () => [state.shift()], useEffect: () => {} },
    'next/link': { default: 'a' },
    './home-results.css': {},
    './leads/retry-search': button,
    '@/lib/outreach/hold-words': counts,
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

test('Spending limits lead to support, uncertain charges and missing requests to read-only review', () => {
  const html = render([
    { ...failure(1), error: 'spend_refused', stop_refusal_reason: 'scan_spend_cap' },
    { ...failure(2), error: 'accounting_uncertain', query: '<script>test</script>' },
    { ...failure(3), query: null },
  ])
  assert.doesNotMatch(html, /<button|Try again|accounting_uncertain|<script>|tile-/)
  assert.match(html, /&lt;script&gt;test&lt;\/script&gt;/)
  assert.equal(html.match(/spending limit\./g)?.length, 1)
  assert.equal(html.match(/href="mailto:support@dazl.ai\?/g)?.length, 1)
  for (const i of [2, 3]) assert.ok(html.includes(`href="/app/leads?job_id=${failure(i).id}"`))
  assert.equal(html.match(/data-testid="unfinished-review"/g)?.length, 2)
})

test('An empty workspace, cancellations and old failures stay quiet', () => {
  assert.equal(render([{ ...failure(1), error: 'cancelled' }, { ...failure(2), created_at: 99 }]), '')
})
