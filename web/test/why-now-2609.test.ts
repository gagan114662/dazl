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

// The review of #2620: hiring wording is not a job posting. The note reads only what the lead's stored records hold: a proof page that is a
// posting, a day read from the posting's own board record, or a board row tied to this company that names a posting's page.
const announcement: WhyNowLead = { ...seriesA, signal: "We're hiring across every team this year, so come build with us.", source_url: 'https://www.saas-three.example/blog/2027-plans' }
const negated: WhyNowLead = { ...seriesA, signal: 'We are not hiring right now, but we will share news here when that changes.', source_url: 'https://www.saas-three.example/blog/update' }
const boardPosting: WhyNowLead = { ...seriesA, signal: 'Posted a Senior Account Executive role, open since 30 Nov 2026.', source_url: 'https://jobs.ashbyhq.com/saas-three/6c1e9b0a-1d2f-4a8e-9b7c-2f4d5e6a7b8c' }
const boardRow = { connector: 'signals:greenhouse-gtm', kind: 'hiring', value: 'Senior Account Executive - posted 2026-11-28', source_url: 'https://boards.greenhouse.io/saasone/jobs/4012345' }

test('#2609 a search that asked for hiring notes each lead whose records hold no job posting, whatever its wording says', () => {
  assert.deepEqual(whyNow(seriesB, hiringSearch).missing, [HIRING_UNPROVEN])
  assert.deepEqual(whyNow(seriesA, hiringSearch).missing, [HIRING_UNPROVEN])
  assert.deepEqual([whyNow(announcement, hiringSearch).kind, whyNow(announcement, hiringSearch).missing], ['Hiring', [HIRING_UNPROVEN]], 'a hiring announcement is hiring news, not a posting')
  assert.deepEqual([whyNow(negated, hiringSearch).kind, whyNow(negated, hiringSearch).missing], [null, [HIRING_UNPROVEN]], 'not hiring is neither hiring nor a posting')
  const graded = { ...seriesA, signal: 'The company is hiring a Senior Account Executive.', signal_kind: 'hiring' }
  assert.deepEqual([whyNow(graded, hiringSearch).kind, whyNow(graded, hiringSearch).missing], ['Hiring', [HIRING_UNPROVEN]], 'a hiring grade on a news page')
  const postLanguage = { ...seriesA, signal: 'The posting asks for someone to own the outbound pipeline from day one.', signal_kind: 'open_role_language' }
  assert.deepEqual([whyNow(postLanguage, hiringSearch).kind, whyNow(postLanguage, hiringSearch).missing], ['Hiring', [HIRING_UNPROVEN]], 'a grade naming a posting nobody saved')
  assert.deepEqual(whyNow({ ...seriesB, enrichments: [...seriesB.enrichments!, { ...boardRow, value: `Unconfirmed: ${boardRow.value}` }] }, hiringSearch).missing, [HIRING_UNPROVEN], 'a board nobody tied to this company')
  assert.deepEqual(whyNow({ ...seriesB, enrichments: [{ ...boardRow, source_url: '' }] }, hiringSearch).missing, [HIRING_UNPROVEN], 'a row with no posting page')
  // The review of #2623: a careers page or a board's own front page lists roles in general; it is not one posting.
  for (const source_url of ['https://www.saas-three.example/careers', 'https://www.saas-three.example/careers?team=sales', 'https://www.saas-three.example/jobs/',
    'https://jobs.lever.co/saas-three', 'https://jobs.eu.lever.co/saas-three', 'https://boards.greenhouse.io/saasthree', 'https://job-boards.eu.greenhouse.io/saasthree',
    'https://jobs.ashbyhq.com/saas-three', 'https://apply.workable.com/saas-three/', 'https://apply.workable.com/en/saas-three', 'https://saas-three.workable.com/',
    'https://jobs.smartrecruiters.com/SaasThree']) {
    const landing = { ...seriesA, signal: "We're always looking for great people to join us.", source_url }
    assert.deepEqual(whyNow(landing, hiringSearch).missing, [HIRING_UNPROVEN], `${source_url} lists no one posting`)
  }
  assert.deepEqual(whyNow(announcement, 'Series A SaaS startups in Toronto that are not hiring').missing, [])
})

// The search's word list reads "recruiting" as hiring, and the strict rule (isHiringTrigger) only "is recruiting": a lead the search
// kept as hiring showed no kind.
test('#2609 recruiting wording keeps its hiring label, and recruiting that stopped gets none', () => {
  const recruiting = { ...seriesA, signal: 'Recruiting a Head of Sales for its Toronto office after the Series A.', signal_kind: null }
  assert.deepEqual([whyNow(recruiting, hiringSearch).kind, whyNow(recruiting, hiringSearch).missing], ['Hiring', [HIRING_UNPROVEN]], 'recruiting news on a news page')
  for (const signal of ['The company is not recruiting until the new year.', 'A recruiting freeze is in place across the company.', 'We stopped recruiting for sales roles in October.'])
    assert.equal(whyNow({ ...seriesA, signal }, hiringSearch).kind, null, signal)
})

test('#2609 a job posting in the lead\'s records lifts the note: its proof page, the board record that dates it, or a board row for the company', () => {
  assert.deepEqual([whyNow(boardPosting, hiringSearch).kind, whyNow(boardPosting, hiringSearch).missing], ['Hiring', []], 'the proof page is a posting on a job board')
  const embedded = { ...boardPosting, source_url: 'https://www.saas-three.example/join-us?gh_jid=4012345', event_date: '2026-11-30', event_date_proof: 'ats_structured', day_verified: true }
  assert.deepEqual([whyNow(embedded, hiringSearch).kind, whyNow(embedded, hiringSearch).missing], ['Hiring', []], "the day was read from the posting's own board record")
  const funded = { ...seriesB, enrichments: [...seriesB.enrichments!, boardRow] }
  assert.deepEqual([whyNow(funded, hiringSearch).kind, whyNow(funded, hiringSearch).missing], ['Funding', []], 'funding news beside a posting the board check saved')
  const workable = { ...seriesA, signal: 'We are hiring a Senior Account Executive to own new business.', source_url: 'https://apply.workable.com/saas-three/j/4F2A9C1B7E/',
    event_date: '2026-11-30', event_date_proof: 'page_bound', day_verified: true }
  assert.deepEqual([whyNow(workable, hiringSearch).kind, whyNow(workable, hiringSearch).missing], ['Hiring', []], 'one posting on Workable, dated on its page')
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
  assert.match(html, /data-testid="why-now-missing">You asked for companies that are hiring\. No job posting is on file for this lead\.</)
  const undated = render(whyNow(seriesA, null))
  assert.doesNotMatch(undated, /why-now-kind|why-now-missing/)
  assert.match(undated, /data-testid="why-now-date">(?:<svg[^]*?<\/svg>)?No dated source</)
})
