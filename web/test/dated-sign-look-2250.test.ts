// #2250: the first search of a new customer's account on production (2026-12-23, release c4afed8e) showed 0 of 23 leads dated. All
// 40 companies it researched came from the business list, with no web search, and each was shown on a sentence from its own site
// saying what it does; nothing looked for a dated sign of a company the list gave. The company's blog post below is a public page as
// dazl's reader read it (fixtures/lead-dates-2250, names, ids and links replaced); the request and its reviewed sign have the shape that
// search had, with other words.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { CheckedLead } from '../lib/discover/check.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
import { discoveredLead } from '../lib/scan/runner.ts'
import { researchBrief } from '../lib/scan/brief-parts.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'

type Rec = { url: string; title: string; company: string; blocks: string[]; text: string }
const rec = (name: string): Rec => JSON.parse(readFileSync(new URL(`./fixtures/lead-dates-2250/${name}`, import.meta.url), 'utf8')) as Rec
const seen = (r: Rec): SeenPage => ({ url: r.url, title: r.title, page_age: null, text: r.text, structured: r.blocks })

const blog = rec('funding-blog.json')
const home = 'https://www.fieldcrew.example/', team = 'https://www.fieldcrew.example/meet-the-team'
const about = 'Today, Fieldcrew powers payroll , compliance , and workforce management for specialty contractors - replacing spreadsheets, paper time cards, and fragmented systems with a single platform built specifically for construction teams.'
const announced = "I'm proud to announce Fieldcrew's $10M Series A led by Harbor Point Capital, with continued support from Keystone Ventures and Northgate Labs, and a new partnership with Meridian Properties."

// The check's own read of each page is refused (403), as busy sites do: what the reader read is what the check has.
test.beforeEach(t => {
  assert.ok('mock' in t)
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }))
})

// A company as the business list hands it to the research (hermes-search listedLead): its name and its website's home page, nothing proven.
const listed = (): CheckedLead => ({ company: 'Fieldcrew', domain: null, signal: '', signal_date: null, evidence_url: home, evidence_quote: null,
  person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '',
  proof: 'unseen', proof_read_by: null, quote_on_page: false, signal_seen: false, claim_lacks: [], date_on_page: false, page_age: null, date: null, date_source: null })

async function researchListed(t: TestContext, brief: string) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-21T12:00:00Z') })
  const record = { domain: 'fieldcrew.example', evidence_url: home, evidence_quote: about, signal: about, signal_date: null, person: 'Dana Ruiz',
    title: 'Founder & CEO', person_source_url: team, email: 'dana.ruiz@fieldcrew.example', email_source_url: team, competitive_relation: 'end_buyer',
    why: 'Runs payroll for contractors.', status: 'complete' }
  const searched: string[][] = [], asked: string[] = [], published: CheckedLead[] = []
  const lead = await researchBuyer(listed(), { location: 'Toronto, ON', offer: 'Payroll outsourcing', roles: ['Founder'], brief }, {
    initialEvidence: [{ url: home, title: 'Fieldcrew', text: about, page_age: null },
      { url: team, title: 'Meet the team | Fieldcrew', text: 'Meet the team. Dana Ruiz Founder & CEO dana.ruiz@fieldcrew.example', page_age: null }],
    ask: async () => ({ action: 'finish', record }),
    fitCheck: async prompt => {
      if (!prompt.includes('\nREQUEST: ')) return null
      asked.push(prompt)
      return { action: 'finish', queries: null, url: null, domain: null, record: { signal: announced, evidence_quote: announced, evidence_url: blog.url, signal_date: null } }
    },
    search: async queries => {
      searched.push(queries)
      return [{ url: blog.url, title: blog.title, search_title: blog.title, search_snippet: 'Fieldcrew raises $10M in Series A funding', text: null, page_age: null }]
    },
    read: async url => url === blog.url ? seen(blog) : null,
    mx: async () => false,
    publish: l => { published.push(l) },
  })
  assert.deepEqual(published, [lead])
  return { lead, searched, asked }
}

test('#2250 a company from the business list, shown on what its own site says it does, takes the dated sign it published', async t => {
  // The kind of business and the place, with a sign the person reviewed that the request plan does not read as any condition.
  const brief = researchBrief('Construction software companies in Toronto', { signals: ['New business registration filed with the provincial registry'], exclude: [] })
  const { lead, searched, asked } = await researchListed(t, brief)
  assert.equal(searched.length, 1, 'one search for a dated sign of this company')
  assert.equal(asked.length, 1, 'one question to pick its sentence')
  assert.deepEqual([lead.evidence_url, lead.evidence_quote, lead.date, lead.date_on_page, lead.proof], [blog.url, announced, '2026-03-25', true, 'confirmed'])
  assert.deepEqual([lead.person, lead.email], ['Dana Ruiz', 'dana.ruiz@fieldcrew.example'])
  const stored = discoveredLead(lead, Date.now())
  assert.deepEqual([stored.event_date, stored.date_status], ['2026-03-25', 'verified'])
})
