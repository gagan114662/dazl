// #2609 (the owner's live test): a lead's panel showed no reason, no date and no score, and a search that asked for companies that are
// hiring listed funding news without saying that no job posting was found. Lead shapes are the two staging searches' stored rows,
// with every company, person and investor name taken out.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as jsx from 'react/jsx-runtime'
import ts from 'typescript'
import * as plain from '../app/app/leads/plain-research-text.ts'
import { HIRING_UNPROVEN, whyNow, type WhyNowLead } from '../lib/scan/why-now.ts'

const hiringSearch = 'Series A SaaS startups in Toronto that are hiring'
const dentalSearch = 'local dental clinics'
const base = { score: 65, fit: 4, intent: 3, source_kind: 'discover', published_at: null, event_date_proof: null, signal_kind: null }
// Dated funding news, read off the page itself and graded by the qualify step.
const seriesB: WhyNowLead = {
  ...base, intent: 4, signal: "Today we're announcing our Series B, led by our long-time partners and joined by a group of new investors.",
  source_url: 'https://www.saas-one.example/blog/series-b', event_date: '2026-11-17', event_date_proof: 'page_bound', day_verified: true,
  signal_kind: 'raised_funding',
  enrichments: [{ connector: 'discover', kind: 'qualification', value: 'MATCH 82/100: The company builds software for finance teams.' }],
}
// Funding news whose date is only in the sentence: no page dates it and nothing graded it.
const seriesA: WhyNowLead = {
  ...base, signal: 'The latest is a $12M Series A announced on 22 Sep 2026.', source_url: 'https://news.example/saas-two', event_date: null,
}
// A clinic's own site copy, undated, that the qualify step graded as a profile fit.
const clinic: WhyNowLead = {
  ...base, signal: 'The clinic is a locally owned dental practice providing complete dental care to families across the region.',
  source_url: 'https://www.clinic.example/about', event_date: null,
  enrichments: [{ connector: 'discover', kind: 'qualification', value: 'MATCH 96/100: The clinic provides complete dental care.' }],
}

test('#2609 a dated reason shows what happened, the day the source page shows, the page that proves it and its graded score', () => {
  assert.deepEqual(whyNow(seriesB, 'Series A SaaS startups in Toronto'), {
    kind: 'Funding',
    claim: "Today we're announcing our Series B, led by our long-time partners and joined by a group of new investors.",
    date: 'Date seen on the source page: 17 Nov 2026',
    proof: { url: 'https://www.saas-one.example/blog/series-b', host: 'saas-one.example' },
    score: 'Match score 82/100',
    missing: [],
  })
})

test('#2609 an undated reason says no page dates it and still shows its stored grade, never a made-up date or score', () => {
  const w = whyNow(seriesA, null)
  assert.equal(w.date, 'No dated source')
  assert.equal(w.score, 'Match 4/5, reason to contact now 3/5')
  assert.equal(w.claim, 'The latest is a $12M Series A announced on 22 Sep 2026.')
  assert.deepEqual(w.proof, { url: 'https://news.example/saas-two', host: 'news.example' })
  const site = whyNow(clinic, dentalSearch)
  assert.deepEqual([site.kind, site.date, site.score, site.missing], [null, 'No dated source', 'Match score 96/100', []])
})

test('#2609 a search that asked for hiring says so on a lead with no job posting, and not on one with a posting', () => {
  assert.deepEqual(whyNow(seriesB, hiringSearch).missing, [HIRING_UNPROVEN])
  assert.deepEqual(whyNow(seriesA, hiringSearch).missing, [HIRING_UNPROVEN])
  const posting = { ...seriesA, signal: 'The company is hiring a Senior Account Executive, posted 2026-11-30.', signal_kind: 'hiring', event_date: '2026-11-30', day_verified: true }
  assert.deepEqual([whyNow(posting, hiringSearch).kind, whyNow(posting, hiringSearch).missing], ['Hiring', []])
  const postLanguage = { ...seriesA, signal: 'The posting asks for someone to own the outbound pipeline from day one.', signal_kind: 'open_role_language' }
  assert.deepEqual([whyNow(postLanguage, hiringSearch).kind, whyNow(postLanguage, hiringSearch).missing], ['Hiring', []])
  assert.deepEqual(whyNow(seriesB, 'Series A SaaS startups in Toronto that are not hiring').missing, [])
})

function load(file: string, modules: Record<string, unknown> = {}) {
  const { outputText } = ts.transpileModule(readFileSync(new URL('../app/app/' + file, import.meta.url), 'utf8'), {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }, fileName: file,
  })
  const exports = {} as Record<string, ComponentType<Record<string, unknown>>>
  runInNewContext(outputText, { exports, require: (id: string) => id === 'react/jsx-runtime' ? jsx : modules[id] })
  return exports
}
const { WhyNowLine } = load('leads/why-now.tsx', { '../ui/icons': load('ui/icons.tsx'), './plain-research-text': plain })
const render = (w: ReturnType<typeof whyNow>, children?: string) => renderToStaticMarkup(createElement(WhyNowLine, { w }, children))

test('#2609 the panel line shows the reason, a link to its proof page, its date, its score and what the search asked for that is missing', () => {
  const html = render(whyNow(seriesB, hiringSearch), 'website check')
  assert.match(html, /data-testid="why-now-kind">Funding</)
  assert.match(html, /data-testid="why-now-score">Match score 82\/100</)
  assert.match(html, /data-testid="why-now-claim">Today we(?:&#x27;|')re announcing our Series B, led by our long-time partners/)
  assert.match(html, /<a [^>]*href="https:\/\/www\.saas-one\.example\/blog\/series-b"[^>]*>(?:<svg[^]*?<\/svg>)?Proof: saas-one\.example<\/a>/)
  assert.match(html, /data-testid="why-now-date">(?:<svg[^]*?<\/svg>)?Date seen on the source page: 17 Nov 2026</)
  assert.match(html, /website check/)
  assert.match(html, /data-testid="why-now-missing">You asked for companies that are hiring\. The reason shown here is not a job posting\.</)
  const undated = render(whyNow(seriesA, null))
  assert.doesNotMatch(undated, /why-now-kind|why-now-missing/)
  assert.match(undated, /data-testid="why-now-date">(?:<svg[^]*?<\/svg>)?No dated source</)
})
