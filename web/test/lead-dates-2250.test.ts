// #2250, #2004: production 2026-12-22 showed 127 of the last 135 leads undated. Two of the proof check's causes, each tested on a public
// page as dazl's reader read it that day (fixtures/lead-dates-2250, names, ids and links replaced):
// - a site answered the reader and refused the check's second read of the same page, so the typed day the reader saw was lost;
// - a public post states its day as SocialMediaPosting.datePublished, a schema.org Article subtype the check did not know.
// The same day two leads were shown with false dates, and the rule for them is the owner's: a page read date or a directory home page
// publish date is never an event date.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkLead, structuredDay } from '../lib/discover/check.ts'
import type { DiscoveredLead, SeenPage } from '../lib/discover/agent.ts'
import { discoveredLead } from '../lib/scan/runner.ts'
import { discoveryHiringDateProven, isDiscoveryHiringLead } from '../lib/scan/timing-proof.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

type Rec = { url: string; title: string; company: string; blocks: string[]; text: string }
const rec = (name: string): Rec => JSON.parse(readFileSync(new URL(`./fixtures/lead-dates-2250/${name}`, import.meta.url), 'utf8')) as Rec
const seen = (r: Rec, markup = true, read_at?: number): SeenPage => ({ url: r.url, title: r.title, page_age: null, text: r.text, ...(markup ? { structured: r.blocks } : {}), ...(read_at ? { read_at } : {}) })
const html = (r: Rec): string => r.blocks.map(b => `<script type="application/ld+json">${b}</script>`).join('\n') + `\n<p>${r.text}</p>`
// What the job board answered to the check's own request in production: status 999, which a Response cannot carry.
const refused = (async () => ({ ok: false, status: 999, url: '', headers: new Headers(), body: null, text: async () => '' })) as unknown as typeof fetch
const leadOf = (r: Rec, quote: string, signal = quote): DiscoveredLead => ({
  company: r.company, domain: null, signal, signal_date: null, evidence_url: r.url, evidence_quote: quote, person: null, title: null,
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
  // A board that now answers the posting is gone (404) has taken it down: the reader's earlier copy dates nothing.
  const removed = (async () => new Response(null, { status: 404 })) as typeof fetch
  const gone = await checkLead(leadOf(r, quote), [seen(r)], removed, 5_000, now)
  assert.deepEqual([gone.date, gone.date_on_page], [null, false])
  // Gone on the check's first read and refused on a later one: the site's word that the posting is gone stands for the whole check.
  let reads = 0
  const goneThenRefused = (async (...args: Parameters<typeof fetch>) => ++reads === 1 ? new Response(null, { status: 404 }) : refused(...args)) as typeof fetch
  const stillGone = await checkLead(leadOf(r, quote), [seen(r)], goneThenRefused, 5_000, now)
  assert.deepEqual([stillGone.date, stillGone.date_on_page], [null, false])
  // A second read answered with an empty body states nothing: the reader's copy still dates the posting.
  const empty = (async () => new Response('', { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch
  const blank = await checkLead(leadOf(r, quote), [seen(r)], empty, 5_000, now)
  assert.deepEqual([blank.date, blank.date_on_page_field], ['2026-11-27', 'JobPosting.datePosted'])
})

test('#2250 a public post dates a lead by its SocialMediaPosting.datePublished, for a sentence of that post only', async () => {
  const r = rec('funding-post.json')
  const now = new Date('2026-12-21T14:37:20Z')
  const quote = 'AI startup Brightwave has secured $950 million in new funding, bringing its valuation to $15.8 billion—up from $10 billion just last fall.'
  const s = structuredDay(html(r), now, false, null, quote)
  assert.deepEqual([s?.day, s?.field], ['2026-05-04', 'SocialMediaPosting.datePublished'])
  // A post's publication day never dates an open role: a hiring signal takes a JobPosting's datePosted only.
  assert.equal(structuredDay(html(r), now, true, null, quote), null)
  const checked = await checkLead(leadOf(r, quote), [seen(r)], refused, 5_000, now)
  assert.deepEqual([checked.proof, checked.date, checked.date_on_page_field], ['confirmed', '2026-05-04', 'SocialMediaPosting.datePublished'])
  // The page prints another account's post under this one, a different event on a different day: the post's day is not its day.
  const other = 'This marks Brightwave\'s third acquisition, following its purchase of Northgate Tech and Tidewell AI in March.'
  assert.equal(structuredDay(html(r), now, false, null, other), null)
  // The same post typed as an Article as well is still a post.
  const both: Rec = { ...r, blocks: r.blocks.map(b => JSON.stringify({ ...JSON.parse(b), '@type': ['Article', 'SocialMediaPosting'] })) }
  assert.equal(structuredDay(html(both), now, false, null, other), null)
  const below = await checkLead(leadOf(r, other), [seen(r)], refused, 5_000, now)
  assert.deepEqual([below.proof, below.date, below.date_on_page], ['confirmed', null, false])
  // A company's own blog post that embeds this public post: the embedded post is not the blog's sentence, so its day neither dates that
  // sentence nor conflicts with the blog post's own day.
  const blog = rec('funding-blog.json')
  const announced = "I'm proud to announce Fieldcrew's $10M Series A led by Harbor Point Capital, with continued support from Keystone Ventures and Northgate Labs, and a new partnership with Meridian Properties."
  const embeds = html({ ...blog, blocks: [...blog.blocks, ...r.blocks] })
  assert.deepEqual([structuredDay(embeds, now, false, new URL(blog.url), announced)?.day, structuredDay(embeds, now, false, new URL(blog.url), announced)?.field], ['2026-03-25', 'BlogPosting.datePublished'])
})

// The plural wording that dates the posting above names hiring. The same words about someone else do not: a sentence about customers on
// the same job page takes no posting day, and a buyer's post saying what it is looking for is not a hiring lead, so its own published
// day is read by the post's rules (wording from careers-quote.test.ts and need-evidence.test.ts).
test('#2250 only hiring wording takes a posting day: a customer\'s or a buyer\'s "looking for a" does not', () => {
  const r = rec('job-board-refused.json')
  const customers = 'Our customers are looking for a faster way to close their books, and finance teams are seeking tools that scale.'
  assert.equal(discoveryHiringDateProven({ signal: customers, evidence_url: r.url, date: '2026-11-27', date_source: 'page', proof: 'confirmed', date_on_page: true }, 365, new Date('2026-12-20T21:52:27Z')), false)
  const buyer = "I'm the founder of Tallyline, a B2B SaaS company, and we're looking for a lead list vendor."
  assert.equal(isDiscoveryHiringLead({ signal: buyer, evidence_url: rec('funding-post.json').url }), false)
})

// Production 2026-12-22: a job page's lead was shown dated the day dazl read the page. This posting was read that day; the page printed
// "10 hours ago" at 23:16 UTC, and the markup's datePosted is that time. The check runs at the production read's moment. Only a claim
// that names hiring takes a job's posting day, so the lead's claim is the hiring the page's own title states.
test('#2250 the moment a page was read is never the day of its event', async () => {
  const r = rec('job-posted-same-day.json')
  const now = new Date('2026-12-22T22:18:23Z')
  const quote = 'The Facility Manager III ensures that client facilities are operated and maintained cost-effectively, safely, efficiently as per the operating parameters of the Statement of Work and management contract.'
  const claim = 'Northline is hiring a Facility Manager III'
  const stamped = (datePosted: string): Rec => ({ ...r, blocks: r.blocks.map(b => JSON.stringify({ ...JSON.parse(b), datePosted })) })
  // The page states a read itself: the check's moment, minutes before it, the bare day of the read, midnight of that day in the page's
  // own zone, the reader's moment when the check runs half an hour later on the reader's copy, a bare day that is still the read's
  // day in the Americas after UTC has turned, the read's moment on a wall clock with no zone (Toronto's), or in a form Date.parse
  // cannot read.
  const reads: [string, Date, number?][] = [['2026-12-22T22:18:23.000Z', now], ['2026-12-22T22:05:00.000Z', now], ['2026-12-22', now],
    ['2026-12-22T00:00:00-05:00', now], ['2026-12-22T22:18:23.000Z', new Date('2026-12-22T22:50:00Z'), now.getTime()],
    ['2026-12-22', new Date('2026-12-23T02:00:00Z')], ['2026-12-22T17:18:23', now], ['2026-12-22T22:18:23.000Z[UTC]', now],
    ['2026-12-22T22:18:23 +0000', now], ['2026-12-22T22:18:23 UTC', now]]
  for (const [at, checkedAt, readAt] of reads) {
    const checked = await checkLead(leadOf(r, quote, claim), [seen(stamped(at), true, readAt)], refused, 5_000, checkedAt)
    assert.deepEqual([checked.proof, checked.date, checked.date_on_page], ['confirmed', null, false], at)
    assert.deepEqual([discoveredLead(checked, checkedAt.getTime()).event_date, discoveredLead(checked, checkedAt.getTime()).date_status], [null, 'undated'], at)
  }
  // A posting time the page states hours before the read is when the role was posted, and dates it.
  const posted = await checkLead(leadOf(r, quote, claim), [seen(r)], refused, 5_000, now)
  assert.deepEqual([posted.date, posted.date_on_page_field], ['2026-12-22', 'JobPosting.datePosted'])
  // The page's own posting, naming this page, beside a related posting that names its own page and was posted at the moment of the read:
  // that posting's day says nothing about when this page's posting appeared.
  const own = { ...JSON.parse(r.blocks[0]) as Record<string, unknown>, url: r.url }
  const related = { ...own, url: 'https://ca.linkedin.com/jobs/view/facility-coordinator-at-northline-4000000003', title: 'Facility Coordinator', datePosted: now.toISOString() }
  const listed = html({ ...r, blocks: [JSON.stringify(related), JSON.stringify(own)] })
  assert.deepEqual([structuredDay(listed, now, true, new URL(r.url))?.day, structuredDay(listed, now, true, new URL(r.url))?.field], ['2026-12-22', 'JobPosting.datePosted'])
})

// Production 2026-12-22: a manufacturer listed on a suppliers directory's home page was dated by the directory's own publication day.
test('#2250 a directory home page\'s publish date never dates a company it lists', async () => {
  const r = rec('directory-home.json')
  const now = new Date('2026-12-22T20:24:08Z')
  const quote = 'KORVENT designs and builds embedded computers for machine vision, GNSS and inertial navigation electronics for mobile robots, and battery-powered data loggers for rotating equipment.'
  // The markup does carry that day, for the page itself.
  assert.deepEqual(structuredDay(html(r), now, false), { day: '2026-01-19', field: 'Article.datePublished', title: null, url: 'https://suppliers-directory.example/#webpage', postings: 0, names_page: false })
  assert.equal(structuredDay(html(r), now, false, new URL(r.url)), null)
  const served = (async () => new Response(html(r), { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch
  for (const fetchImpl of [served, refused]) {
    const checked = await checkLead(leadOf(r, quote), [seen(r)], fetchImpl, 5_000, now)
    assert.deepEqual([checked.proof, checked.date, checked.date_on_page], ['confirmed', null, false])
    assert.equal(discoveredLead(checked, now.getTime()).event_date, null)
  }
  // The same front door under a language path, a home file or a language or tracking parameter, its markup naming that address as
  // the page; a two-letter path that is not a language is an ordinary page.
  const at = (address: string): Rec => ({ ...r, url: address, blocks: r.blocks.map(b => b.split('https://suppliers-directory.example/#webpage').join(`${address}#webpage`)) })
  for (const front of ['/en/', '/home', '/?lang=en', '/vi/', '/zh-Hant/', '/?mc_cid=abc', '/?_ga=2.1', '/?amp'].map(path => `https://suppliers-directory.example${path}`)) {
    assert.equal(structuredDay(html(at(front)), now, false, new URL(front)), null, front)
  }
  const section = 'https://suppliers-directory.example/hr/'
  assert.equal(structuredDay(html(at(section)), now, false, new URL(section))?.day, '2026-01-19')
  // A member's page that now redirects to the home page has been taken down: the home page's day does not date the member, read
  // by the check, by the reader, or by the check after the reader. Here the home page's Article names no page, so it would.
  const unnamed: Rec = { ...r, blocks: r.blocks.map(b => { const j = JSON.parse(b); for (const n of j['@graph'] ?? []) if (n['@type'] === 'Article') delete n.mainEntityOfPage; return JSON.stringify(j) }) }
  const member = 'https://suppliers-directory.example/members/korvent'
  const toHome = (async (url: string) => url === member ? new Response(null, { status: 301, headers: { location: r.url } }) : new Response(html(unnamed), { status: 200, headers: { 'content-type': 'text/html' } })) as typeof fetch
  const asRead: SeenPage = { ...seen(unnamed), url: member, read_url: r.url }
  for (const [pages, fetchImpl] of [[[], toHome], [[asRead], refused], [[{ ...asRead, read_url: undefined }], toHome]] as [SeenPage[], typeof fetch][]) {
    const checked = await checkLead({ ...leadOf(r, quote), evidence_url: member }, pages, fetchImpl, 5_000, now)
    assert.deepEqual([checked.proof, checked.date, checked.date_on_page], ['confirmed', null, false])
  }
  const kept = await checkLead({ ...leadOf(r, quote), evidence_url: member }, [{ ...asRead, read_url: undefined }], refused, 5_000, now)
  assert.equal(kept.date, '2026-01-19', 'the same markup read at the member\'s own address')
})
