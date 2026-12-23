import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import * as leadsView from '../lib/scan/leads-view.ts'
import * as readyRoutes from '../app/app/leads/ready-routes.ts'
import * as recovery from '../app/app/leads/search-recovery.ts'
import * as windowNotice from '../lib/scan/window-notice.ts'
import * as sourceAvailability from '../lib/scan/source-availability.ts'
import * as plainProblem from '../lib/plain-problem.ts'
import * as discoverCard from '../lib/discover/card.ts'
import * as undatedProof from '../lib/scan/proof-undated.ts'
import { signalReadings } from '../lib/scan/targeting.ts'

const require = createRequire(import.meta.url)
const load = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const compile = (source: string, file: string) => ts.transpileModule(source, { fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
const signalExports = {} as { default: ComponentType<Record<string, unknown>> }
vm.runInNewContext(compile(load('app/app/leads/signal-notes.tsx'), 'signal-notes.tsx'), { exports: signalExports, require })
const modules: Record<string, unknown> = {
  './signal-notes': signalExports, './ready-routes.ts': readyRoutes, './search-recovery': recovery,
  '@/lib/scan/leads-view': leadsView, '@/lib/scan/window-notice': windowNotice,
  '@/lib/scan/source-availability': sourceAvailability, '@/lib/plain-problem': plainProblem,
  '@/lib/discover/card': discoverCard, '@/lib/scan/proof-undated': undatedProof,
  '../search-entry-context': { useHomeForm: () => true },
  'next/link': { default: 'a' },
}
const otherModule = new Proxy({ default: () => null }, { get: (target, key) => key in target ? target[key as 'default'] : () => null })

// A wrong-job response is rejected before render, so initialize the real component's hooks with the stale state itself.
function renderLeads(fixture: Record<string, unknown>) {
  const file = 'app/app/leads/leads-client.tsx'
  const source = load(file)
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const wanted = new Set(['icp', 'jobId', 'status', 'outcomeNotes', 'keyState'])
  const replacements: { start: number; end: number; text: string }[] = []
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && node.initializer && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(parsed) === 'useState') {
      const name = node.name.elements[0]?.getText(parsed)
      if (name && wanted.has(name) && node.initializer.arguments.length === 1) {
        const arg = node.initializer.arguments[0]
        replacements.push({ start: arg.getStart(parsed), end: arg.getEnd(), text: `globalThis.__leadsFixture.${name}` })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(parsed)
  assert.equal(replacements.length, wanted.size)
  let instrumented = source
  for (const r of replacements.sort((a, b) => b.start - a.start)) instrumented = instrumented.slice(0, r.start) + r.text + instrumented.slice(r.end)
  const exports = {} as { default: ComponentType<Record<string, unknown>> }
  vm.runInNewContext(compile(instrumented, file), {
    exports, __leadsFixture: fixture, URL, Intl, process: { env: { NEXT_PUBLIC_DAZL_STAGING: '' } },
    require: (id: string) => modules[id] ?? (id.startsWith('@/') || id.startsWith('.') ? otherModule : require(id)),
  })
  return renderToStaticMarkup(createElement(exports.default))
}

test('#2084 #1862 #1727 #1042: rendered notices belong to the current job and weekly watch requires a key', () => {
  const job = '1'.repeat(24), other = '2'.repeat(24)
  const wording = 'Eröffnet einen neuen Standort'
  const query = `Independent firms. ${wording}`
  const wordings = signalReadings(query, JSON.stringify({ summary: 'Independent firms', signals: ['hiring SDRs', wording] }))
  const icp = { icp: { summary: 'Independent firms', who: [], industries: [], sizes: [], where: [], signals: ['hiring SDRs', wording], exclude: [] }, source: 'user' }
  const notes = { job, freeSearchKept: false, wordings }
  const base = { icp, jobId: job, status: 'done', outcomeNotes: notes, keyState: null }
  const signalCount = (html: string) => (html.match(/data-testid="signal-notes"/g) ?? []).length
  const signalHtml = renderLeads(base)
  assert.equal(signalCount(signalHtml), 1)
  const signalSection = signalHtml.match(/<section[^>]*data-testid="signal-notes"[\s\S]*?<\/section>/)?.[0] ?? ''
  assert.ok(signalSection.includes(wording))
  assert.ok(signalSection.includes('the search model receives this wording as written if the search runs'))
  assert.ok(signalSection.includes('href="/app/business"'))
  assert.equal(signalCount(renderLeads({ ...base, outcomeNotes: { ...notes, job: other } })), 0, 'signal for another job')
  for (const status of ['', 'loading', 'pending', 'queued', 'running', 'enriching', 'failed']) assert.equal(signalCount(renderLeads({ ...base, status })), 0, `signal while ${status || 'unset'}`)
  for (const wordings of [null, []]) assert.equal(signalCount(renderLeads({ ...base, outcomeNotes: { ...notes, wordings } })), 0)
  const free = { job, freeSearchKept: true, wordings: null }
  const count = (html: string) => (html.match(/data-testid="free-search-not-used"/g) ?? []).length
  const failed = renderLeads({ ...base, status: 'failed', outcomeNotes: free })
  assert.equal(count(failed), 1)
  assert.ok(failed.includes("This search didn&#x27;t use up a free search."))
  assert.equal(count(renderLeads({ ...base, status: 'failed', outcomeNotes: { ...free, job: other } })), 0, 'free-search notice for another job')
  assert.equal(count(renderLeads({ ...base, status: 'failed', outcomeNotes: { ...free, freeSearchKept: false } })), 0)
  assert.equal(count(renderLeads({ ...base, status: 'failed', outcomeNotes: null })), 0)
  // Only a failed search gave its free search back: every other state the page can hold shows no notice, even with a kept note.
  for (const status of ['', 'loading', 'pending', 'queued', 'running', 'enriching', 'done']) assert.equal(count(renderLeads({ ...base, status, outcomeNotes: free })), 0, `free-search notice while ${status || 'unset'}`)
  for (const status of ['', 'loading', 'pending', 'queued', 'running', 'enriching', 'done', 'failed']) {
    for (const [keyState, expected] of [[{ has_key: true, trial: null }, 1], [{ has_key: false, trial: null }, 0], [{ has_key: false, trial: { remaining: 1 } }, 0], [{ has_key: false, trial: { remaining: 0 } }, 0], [null, 0]] as const) {
      const html = renderLeads({ ...base, status, keyState })
      assert.ok(html.includes('Profile used:'))
      assert.equal((html.match(/Watch this weekly/g) ?? []).length, expected, `weekly watch needs a key while ${status || 'unset'}`)
    }
  }
})
