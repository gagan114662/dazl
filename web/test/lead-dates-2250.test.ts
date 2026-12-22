// #2250, #2004: production 2026-12-22 showed 127 of the last 135 leads undated. Two of the proof check's causes, each tested on a public
// page as dazl's reader read it that day (fixtures/lead-dates-2250, names, ids and links replaced):
// - a site answered the reader and refused the check's second read of the same page, so the typed day the reader saw was lost;
// - a public post states its day as SocialMediaPosting.datePublished, a schema.org Article subtype the check did not know.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkLead, structuredDay } from '../lib/discover/check.ts'
import type { DiscoveredLead, SeenPage } from '../lib/discover/agent.ts'
import { discoveredLead } from '../lib/scan/runner.ts'

type Rec = { url: string; title: string; company: string; blocks: string[]; text: string }
const rec = (name: string): Rec => JSON.parse(readFileSync(new URL(`./fixtures/lead-dates-2250/${name}`, import.meta.url), 'utf8')) as Rec
const seen = (r: Rec, markup = true): SeenPage => ({ url: r.url, title: r.title, page_age: null, text: r.text, ...(markup ? { structured: r.blocks } : {}) })
const html = (r: Rec): string => r.blocks.map(b => `<script type="application/ld+json">${b}</script>`).join('\n') + `\n<p>${r.text}</p>`
// What the job board answered to the check's own request in production: status 999, which a Response cannot carry.
const refused = (async () => ({ ok: false, status: 999, url: '', headers: new Headers(), body: null, text: async () => '' })) as unknown as typeof fetch
const leadOf = (r: Rec, quote: string): DiscoveredLead => ({
  company: r.company, domain: null, signal: quote, signal_date: null, evidence_url: r.url, evidence_quote: quote, person: null, title: null,
  person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: 'recorded page',
})

test('#2250 a job board that refuses the second read keeps the posting day its reader saw', async () => {
  const r = rec('job-board-refused.json')
  const quote = 'The team at Lakeshore Family Dental located in Toronto, ON are looking for a passionate, hard-working Dental Administrator/ Administrative Assistant on a full-time basis.'
  const now = new Date('2026-12-20T21:52:27Z')
  const checked = await checkLead(leadOf(r, quote), [seen(r)], refused, 5_000, now)
  assert.equal(checked.proof, 'confirmed')
  assert.deepEqual([checked.date, checked.date_on_page, checked.date_on_page_field], ['2026-11-27', true, 'JobPosting.datePosted'])
  const stored = discoveredLead(checked, now.getTime())
  assert.deepEqual([stored.event_date, stored.event_date_proof, stored.date_status], ['2026-11-27', 'page_structured', 'verified'])
  // The same read without the reader's markup has no day to give: the date comes from the page, never from the check.
  const bare = await checkLead(leadOf(r, quote), [seen(r, false)], refused, 5_000, now)
  assert.deepEqual([bare.proof, bare.date, bare.date_on_page], ['confirmed', null, false])
})

test('#2250 a public post dates a lead by its SocialMediaPosting.datePublished', async () => {
  const r = rec('funding-post.json')
  const now = new Date('2026-12-21T14:37:20Z')
  const s = structuredDay(html(r), now, false)
  assert.deepEqual([s?.day, s?.field], ['2026-05-04', 'SocialMediaPosting.datePublished'])
  // A post's publication day never dates an open role: a hiring signal takes a JobPosting's datePosted only.
  assert.equal(structuredDay(html(r), now, true), null)
  const quote = 'AI startup Brightwave has secured $950 million in new funding, bringing its valuation to $15.8 billion—up from $10 billion just last fall.'
  const checked = await checkLead(leadOf(r, quote), [seen(r)], refused, 5_000, now)
  assert.deepEqual([checked.proof, checked.date, checked.date_on_page_field], ['confirmed', '2026-05-04', 'SocialMediaPosting.datePublished'])
})
