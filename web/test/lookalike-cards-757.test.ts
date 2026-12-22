import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createElement, useEffect, useMemo, useRef, useState, type ComponentType } from 'react'
import * as filters from '../app/app/leads/leads-table-filter.ts'
import * as bulk from '../app/app/leads/leads-bulk.ts'
import * as sourceQuoteDisplay from '../app/app/leads/source-quote-display.ts'
import { COMPANY_INBOX_LABEL } from '../lib/discover/card.ts'
import { contactTotals } from '../app/app/leads/result-contacts.ts'
import { renderToStaticMarkup } from 'react-dom/server'
import * as jsx from 'react/jsx-runtime'
import ts from 'typescript'
import { leadLookalikeFit, type LookalikeBlock, type LookalikeFit } from '../lib/scan/lookalike-discovery.ts'

const source = (name: string) => readFileSync(new URL('../app/app/leads/' + name + '.tsx', import.meta.url), 'utf8')
function load(name: string, modules: Record<string, unknown> = {}) {
  const { outputText } = ts.transpileModule(source(name), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: name + '.tsx',
  })
  const exports = {} as Record<string, ComponentType<Record<string, unknown>>>
  runInNewContext(outputText, { exports, require: (id: string) => id === 'react/jsx-runtime' ? jsx : modules[id] })
  return exports
}
const components = load('lookalike-fit')
const cohort: LookalikeBlock = {
  v: 1, p: 8, q: 8, h: { p: 1, b: 0.5, n: 4 }, k: { c: '12345', x: '', n: '' },
  f: [{ d: 'i', t: 'dental', display: 'Dental', n: 7, x: 4 }, { d: 's', t: '51 200', display: '51-200', n: 2, x: 3 }],
}
const row = { company: 'Hill Dental', signal: 'Opening a second office', evidence_excerpt: '51–200 employees' }
const fit = leadLookalikeFit(cohort, row, false)
const renderFit = (fit?: LookalikeFit | null) => renderToStaticMarkup(createElement(components.LookalikeReasons, { fit }))

test('#757 the lead panel, review and research rows show the reasons outside Details, separately from timing', () => {
  const client = source('leads-client')
  assert.match(client, /className="lead-evidence"[^]*?<LookalikeReasons fit=\{l\.lookalike_fit\} \/>\s*<\/section>/)
  assert.match(client, /data-testid="review-row">\s*<ReviewCompanyWebsite lead=\{l\} \/>\s*<LookalikeReasons fit=\{l\.lookalike_fit\} \/>/)
  const rendered = renderFit(fit)
  assert.match(rendered, /100% fit to your supplied customers/)
  assert.match(rendered, /Dental.*7 of 8 customers/)
  assert.match(rendered, /51-200.*2 of 8 customers/)
  assert.match(rendered, /No verified current intent/)
  assert.doesNotMatch(rendered, /<details|ready to buy/i)
  const proven = renderFit(leadLookalikeFit(cohort, row, true))
  assert.match(proven, /current event was verified separately/)
  assert.doesNotMatch(proven, /No verified current intent/)
  assert.match(renderFit(leadLookalikeFit(cohort, { company: 'Cloud', signal: 'Opening' }, false)), /No shared traits/)
  assert.equal(renderFit(null), '')
})

function loadTable() {
  const views: unknown[][] = []
  const { default: Table } = load('leads-table', {
    react: { useEffect, useMemo, useRef, useState },
    '../ui/icons': load('../ui/icons'),
    './leads-table-filter.ts': filters,
    './source-quote-display': sourceQuoteDisplay,
    './result-contacts': { contactTotals },
    './search-view': { useSearchView: (...args: unknown[]) => views.push(args) },
    './lookalike-fit': components,
    './leads-table-sort.ts': { readLeadsSort: () => ({ key: 'fit', dir: 'desc' }), sortLeads: (rows: unknown) => rows },
    '@/lib/discover/card': { discoverHeatRank: () => 0, discoverHeat: () => null },
    '@/lib/scan/lead-card': { leadCardSummary: (lead: typeof row) => lead },
    '@/lib/people/lead-person': { leadPerson: () => ({ name: 'Alex' }) },
    '@/lib/scan/opportunity': { identityOf: () => null },
    './lead-heat-badge': { LeadHeatBadge: () => null },
    './leads-bulk.ts': bulk,
    './leads-bulk-bar': { LeadsBulkBar: () => null },
  })
  return { Table, views }
}

test('#757 both desktop and phone table cells expose a customer match and keep the normal person and signal', () => {
  const { Table, views } = loadTable()
  const render = (match: LookalikeFit | null) => renderToStaticMarkup(createElement(Table, {
    leads: [{ id: 'id', ...row, lookalike_fit: match }], approved: {}, drafted: new Set(), icpWho: '', jobId: 'search-1',
  }))
  const cells = render(fit).match(/<td\b[^]*?<\/td>/g)!
  assert.deepEqual(views, [['search-1', 'shown']])
  assert.match(cells[1], /sm:hidden[^]*?100% fit · Dental, 51-200[^]*Alex/)
  assert.match(cells[2], /100% fit · Dental, 51-200[^]*Opening a second office/)
  assert.doesNotMatch(render(null), /lookalike-inline/)
})

test('a research preview shows a sourced channel without claiming fit, approval or a ready search view', () => {
  const { Table, views } = loadTable()
  const inbox = { connector: 'discover', kind: 'email', label: COMPANY_INBOX_LABEL,
    value: 'office@hill.example', source_url: 'https://hill.example/contact' }
  const lead = { ...row, id: 'id', lookalike_fit: fit, source_kind: 'discover', company_domain: 'hill.example', contact: null }
  const render = (tab: string, suppressed: number, researchIds?: Set<string>) => renderToStaticMarkup(createElement(Table, {
    leads: [{ ...lead, enrichments: [{ ...inbox, suppressed }] }], approved: { id: true }, drafted: new Set(['id']),
    tab, researchIds, icpWho: '', jobId: 'search-1',
  }))
  for (const html of [render('research', 0), render('review', 0, new Set(['id']))]) {
    assert.match(html, /Research only/)
    assert.match(html, /office@hill\.example/)
    assert.doesNotMatch(html, /Approved|Ready to contact|lookalike-inline/)
  }
  assert.doesNotMatch(render('research', 1), /office@hill\.example/)
  assert.deepEqual(views, Array.from({ length: 3 }, () => ['search-1', null]))
})

test('#757 supplied account drops and unreadable lists explain exclusions without exposing internal codes', () => {
  assert.match(source('leads-client'), /<LookalikeExclusions reasons=\{quality\?\.drop_reasons\} \/>/)
  const render = (reasons: Record<string, number>) => renderToStaticMarkup(createElement(components.LookalikeExclusions, { reasons }))
  const text = render({ lookalike_supplied_customer: 3, lookalike_supplied_competitor: 1, lookalike_supplied_negative: 2, lookalike_unreadable: 4, other: 99 })
  assert.match(text, /3 matched customers you supplied/)
  assert.match(text, /1 matched a competitor you supplied/)
  assert.match(text, /2 matched accounts you marked as poor fits/)
  assert.match(text, /4 couldn’t be checked against your list/)
  assert.doesNotMatch(text, /lookalike_|99/)
  assert.equal(render({ other: 4, lookalike_unreadable: 0 }), '')
})
