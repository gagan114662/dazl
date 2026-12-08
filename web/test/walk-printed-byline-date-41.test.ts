// GetFoolish/dazl-qa#41 (launch walk on production, 2026-12-08), defect 1: two of three result cards said the source page shows no
// date ("The page prints no date. This is the day the search index dates the page." and "Dazl could not confirm the date of this news
// on the page") although each article prints its publication day in plain sight. Both leads were demoted for it.
//
// Fixtures (test/fixtures/source-pages):
//   tasteofmanchester-lucky-gyros-20260820.html  the REAL public page, fetched once on 2026-12-08 (script, style, noscript and iframe
//     blocks removed, nothing else changed). Its day is a plain byline, <p class="meta">20 August 2026 by Rhiannon Ingle</p>: no JSON-LD,
//     no published-time meta tag, no <time> element. The event itself is written with no year ("on Monday 24th August").
//   SYNTHETIC-news-date-beside-author.html       SYNTHETIC (invented company): the second page could not be fetched for a fixture, so
//     this reproduces what the walk described: the day alone in a side panel between the section and the author, the same day in an
//     article:published_time meta tag, the event written with no year.
// No network (stub fetch), no model, no key, no credits.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkLead } from '../lib/discover/check.ts'
import { PUBLISHED_LINE_FIELD, publishedLineDay } from '../lib/discover/published-line.ts'
import { discoveredLead } from '../lib/scan/runner.ts'
import { discoverProofHold } from '../lib/discover/card.ts'
import type { DiscoveredLead, SeenPage } from '../lib/discover/agent.ts'

const NOW = new Date('2026-12-08T16:00:00Z')
const page = (name: string) => readFileSync(new URL(`./fixtures/source-pages/${name}`, import.meta.url), 'utf8')
const GYROS_URL = 'https://tasteofmanchester.com/news/free-gyros-lucky-gyros-set-to-give-away-100-free-gyros-next-week/'
const GYROS_HTML = page('tasteofmanchester-lucky-gyros-20260820.html')
const NEWS_URL = 'https://news.example.com/region/news/2180858-harbourline-restaurant-group-prepares-to-open-city-centre-site-next-month'
const NEWS_HTML = page('SYNTHETIC-news-date-beside-author.html')

const serve = (pages: Record<string, string>, status = 200): typeof fetch => (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input)
  const body = pages[url]
  if (body === undefined || status !== 200) return new Response('refused', { status: body === undefined ? 404 : status })
  const r = new Response(body, { status: 200, headers: { 'content-type': 'text/html' } })
  Object.defineProperty(r, 'url', { value: url })
  return r
}) as typeof fetch

const gyros = (o: Partial<DiscoveredLead> = {}): DiscoveredLead => ({
  company: 'Lucky Gyros', domain: 'luckygyros.co.uk', signal: 'Opening its first site in Manchester Arndale Food Court on Monday 24th August',
  signal_date: '2026-08-20', evidence_url: GYROS_URL, evidence_quote: 'will open its doors in Manchester Arndale’s Food Court on Monday 24th August',
  person: 'Michael Jebelli', title: 'Founder', person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: 'new site', ...o,
})
const news = (o: Partial<DiscoveredLead> = {}): DiscoveredLead => ({
  company: 'Harbourline Restaurant Group', domain: null, signal: 'Tiller Room opens 9 November on Dalton Row, the group’s ninth restaurant',
  signal_date: '2026-10-15', evidence_url: NEWS_URL, evidence_quote: 'will become its first opening in the city centre when it opens its doors on Monday, November 9',
  person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: 'new site', ...o,
})
// What Claude's reader hands back for a page: its text, one block a line, no markup at all (so no meta tag and no JSON-LD to fall back on).
const READER_TEXT = ['Harbourline Restaurant Group prepares to open city centre site next month', 'Hospitality', 'October 15 2026', 'Nell Hodgkin', 'Write a comment',
  'Tiller Room, the latest restaurant from Harbourline Restaurant Group, will become its first opening in the city centre when it opens its doors on Monday, November 9.',
  'Led by chef Andras Sheldon, Tiller Room will be located in the Quay Building on Dalton Row, with 60 covers.', 'More from the region', '© 2026 Example Business News. All rights reserved.'].join('\n')

// ---- the two pages from the walk ----
test('real page: a plain "20 August 2026 by <author>" byline dates the lead (the walk said the page shows no date)', async () => {
  for (const signal_date of ['2026-08-20', '2026-08-24', null]) {   // whichever day the search claimed: the page's own printed day decides
    const c = await checkLead(gyros({ signal_date }), [], serve({ [GYROS_URL]: GYROS_HTML }), 2_000, NOW)
    assert.equal(c.proof, 'confirmed')
    assert.equal(c.quote_on_page, true)
    assert.equal(c.date, '2026-08-20', `signal_date ${signal_date}`)
    assert.equal(c.date_source, 'page')
    assert.equal(c.date_on_page, true)
    assert.equal(c.date_on_page_field, PUBLISHED_LINE_FIELD)
    assert.equal(c.reason_age_days, 110)
  }
})

test('synthetic page, read by the reader as text with the site refusing dazl: the day alone beside the author dates the lead, not the search index', async () => {
  const seen: SeenPage[] = [{ url: NEWS_URL, title: 'Harbourline Restaurant Group prepares to open city centre site next month', page_age: 'October 15, 2026', text: READER_TEXT }]
  const c = await checkLead(news(), seen, serve({ [NEWS_URL]: NEWS_HTML }, 403), 2_000, NOW)
  assert.equal(c.proof, 'confirmed')
  assert.equal(c.date, '2026-10-15')
  assert.equal(c.date_source, 'page', 'the page prints the day: it is not the search index\'s date')
  assert.equal(c.date_on_page, true)
  assert.equal(c.date_on_page_field, PUBLISHED_LINE_FIELD)
})

test('synthetic page, read by dazl as HTML: the same day, and it is the printed one', async () => {
  const c = await checkLead(news({ signal_date: null }), [], serve({ [NEWS_URL]: NEWS_HTML }), 2_000, NOW)
  assert.equal(c.date, '2026-10-15')
  assert.equal(c.date_source, 'page')
  assert.equal(c.date_on_page, true)
})

test('the stored lead: a verified date, never "The page prints no date", and the card holds nothing for its date', async () => {
  const c = await checkLead(gyros(), [], serve({ [GYROS_URL]: GYROS_HTML }), 2_000, NOW)
  const stored = discoveredLead(c, Math.floor(NOW.getTime() / 1000))
  assert.equal(stored.event_date, '2026-08-20')
  assert.equal(stored.date_status, 'verified')
  assert.equal(stored.event_date_proof, 'page_structured', 'a publication day is the page\'s own day for the article; it is not claimed as bound to the event sentence')
  assert.equal(stored.event_date_proof_note, 'the proof page prints this day as its publication date')
  assert.equal(stored.timing_note, null)
  const hold = discoverProofHold({ ...stored, source_kind: 'discover', review_reason: null, fit: 4, intent: 4 } as never, NOW)
  assert.equal(hold, null)
})

// ---- what a publication line is, and is not ----
test('publishedLineDay: bylines in the forms pages print', () => {
  for (const [line, day, author] of [
    ['20 August 2026 by Rhiannon Ingle', '2026-08-20'], ['25 JUNE 2026 / BY NEIL SOWERBY', '2026-06-25'], ['By Dana Ruiz on August 20, 2026', '2026-08-20'], ['Date: 20 August 2026', '2026-08-20'], ['Aug. 20, 2026, 9:15 a.m. ET', '2026-08-20', 'Dana Ruiz'],
    ['October 15 2026', '2026-10-15', 'Nell Hodgkin'], ['*October 15 2026*', '2026-10-15', 'By Nell Hodgkin'],
    ['Published: Thursday, 20 August 2026, 10:30 am', '2026-08-20'], ['Posted on August 20, 2026 by Dana Ruiz-O’Neil | 4 min read', '2026-08-20'],
    ['By Dana Ruiz · 2026-08-20', '2026-08-20'], ['**Published:** 15 Oct 2026', '2026-10-15'], ['First published 20th August 2026 at 09.15 BST', '2026-08-20'],
  ] as [string, string, string?][]) assert.equal(publishedLineDay(`Headline here\n${line}\n${author ?? 'The article begins here and runs on.'}\nMore text follows here.`), day, line)
})

test('publishedLineDay: a date alone on its line needs the author beside it, and is never a masthead or another date\'s value', () => {
  assert.equal(publishedLineDay('Headline here\nOctober 15 2026\nThe article begins here and runs on.'), null, 'no author beside it')
  assert.equal(publishedLineDay('Tuesday, December 8, 2026\nNorth West\nHeadline here\nUpdated 3 Jan 2019', '2026-12-08'), null, 'today\'s date on a masthead')
  assert.equal(publishedLineDay('Nell Hodgkin\nTuesday, December 8, 2026\nText.', '2026-12-07'), '2026-12-08', 'the same line on another day is an ordinary byline')
  for (const label of ['Last updated', 'Closing date', 'Deadline', 'Expires', 'Event date', 'Jane Doe says:', '3 comments'])
    assert.equal(publishedLineDay(`Headline here\n${label}\n3 December 2026\nNell Hodgkin`), null, label)
})

test('publishedLineDay: a line that says anything else is not a byline', () => {
  for (const line of [
    'Updated 20 August 2026', 'Last modified: 20 August 2026', '© 20 August 2026 Example Ltd', 'Opens 20 August 2026', 'Closing date: 20 August 2026',
    'Apply by 20 August 2026', 'Lucky Gyros opened on 20 August 2026', 'Valid until 20 August 2026', '20 August 2026 by the canal', 'From 20 August 2026', 'On 20 August 2026',
    '08/10/2026', '20 August 2026 to 24 August 2026',
  ]) assert.equal(publishedLineDay(`Headline here\n${line}\nText.`), null, line)
  assert.equal(publishedLineDay(`A sentence that is far longer than any byline: ${'word '.repeat(30)}20 August 2026`), null)
})

test('publishedLineDay: two different printed days are a listing, so neither is this article\'s; the same day twice is one day', () => {
  assert.equal(publishedLineDay('Posted 3 November 2026\nFirst item\nPosted 14 October 2026\nSecond item'), null)
  assert.equal(publishedLineDay('Title\n14 October 2026\nAnn Lee\nBody.\nPosted 14 October 2026 by Ann Lee'), '2026-10-14')
})

// ---- the guards that still hold ----
const stub = (text: string, o: Partial<DiscoveredLead> = {}) => {
  const url = 'https://news.example.com/item'
  const lead: DiscoveredLead = { company: 'Larkmoor Dental', domain: null, signal: 'opening a second clinic', signal_date: null, evidence_url: url, evidence_quote: 'Larkmoor Dental is opening a second clinic in Leeds',
    person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '', ...o }
  return checkLead(lead, [{ url, title: 'Larkmoor Dental', page_age: null, text }], serve({}), 2_000, NOW)
}

test('guard: an "Updated" line, or a news index with several days, still dates nothing', async () => {
  assert.equal((await stub('Larkmoor news\nUpdated 14 October 2026\nLarkmoor Dental is opening a second clinic in Leeds.')).date, null)
  assert.equal((await stub('Latest\n3 November 2026\nBrindle Works wins an award.\n14 October 2026\nLarkmoor Dental is opening a second clinic in Leeds.\n28 September 2026\nOsprey Freight names a finance chief.')).date, null)
})

test('guard: a quote that itself names an earlier year is old news republished: the byline does not make it recent', async () => {
  const c = await stub('Archive\n14 October 2026 by Ann Lee\nIn 2019 Larkmoor Dental is opening a second clinic in Leeds.', { evidence_quote: 'In 2019 Larkmoor Dental is opening a second clinic in Leeds' })
  assert.equal(c.date, null)
})

test('guard: a byline in the future is a wrong date, and one older than the limit is history', async () => {
  const future = await stub('News\n20 December 2026 by Ann Lee\nLarkmoor Dental is opening a second clinic in Leeds.')
  assert.equal(future.date, null); assert.equal(future.reason_stale, true)
  const old = await stub('News\n14 October 2024 by Ann Lee\nLarkmoor Dental is opening a second clinic in Leeds.')
  assert.equal(old.date, null); assert.equal(old.reason_stale, true)
})

test('guard: a hiring lead is dated by its posting, never by an article byline', async () => {
  const url = 'https://larkmoor.example.com/careers/dental-nurse'
  const lead: DiscoveredLead = { company: 'Larkmoor Dental', domain: null, signal: 'Hiring a dental nurse', signal_date: null, evidence_url: url, evidence_quote: 'Larkmoor Dental is hiring a dental nurse in Leeds',
    person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '' }
  const c = await checkLead(lead, [{ url, title: 'Dental nurse', page_age: null, text: 'Careers\n14 October 2026 by Ann Lee\nLarkmoor Dental is hiring a dental nurse in Leeds.' }], serve({}), 2_000, NOW)
  assert.equal(c.date, null)
})

test('guard: a different day the page already gave (an age bound to the event sentence) is not overwritten by the byline', async () => {
  const c = await stub('News\n20 October 2026 by Ann Lee\nLarkmoor Dental is opening a second clinic in Leeds, announced 3 days ago.', { evidence_quote: 'Larkmoor Dental is opening a second clinic in Leeds, announced 3 days ago' })
  assert.equal(c.date, '2026-12-05')
  assert.equal(c.date_on_page_field ?? null, null)
})

test('guard: a day the page ties to the event sentence still wins over the byline', async () => {
  const c = await stub('News\n20 October 2026 by Ann Lee\nOn 14 October 2026 Larkmoor Dental is opening a second clinic in Leeds.', { signal_date: '2026-10-14' })
  assert.equal(c.date, '2026-10-14')
  assert.equal(c.date_on_page_field ?? null, null)
})
