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
//
// THE RULE (review of PR #2190): a printed byline date only moves a lead from "no date found" to "source dated, to check" (held for the
// person's review); it never verifies a date and never makes a lead ready on its own, and it is never stored as the day of the event.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { checkLead } from '../lib/discover/check.ts'
import { publishedLineDay } from '../lib/discover/published-line.ts'
import { discoveredLead, publishedOnly } from '../lib/scan/runner.ts'
import { discoverProofHold, discoverState, discoverMissing } from '../lib/discover/card.ts'
import { currentnessHeldFromRow } from '../lib/outreach/currentness.ts'
import { reviewTimingCopy } from '../lib/scan/leads-view.ts'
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

// ---- the two pages from the walk: source dated, lead held for review with honest wording, not ready ----
const NOW_S = Math.floor(NOW.getTime() / 1000)
// the stored row as the runner writes it for a lead that waits for the person's check
const asReview = (c: Awaited<ReturnType<typeof checkLead>>) => ({ ...discoveredLead(c, NOW_S), source_kind: 'discover', review_reason: 'source_review_required', human_confirmed_from: null, company_domain: 'luckygyros.co.uk', fit: 4, intent: 4,
  enrichments: [{ kind: 'person', connector: 'discover', value: 'Michael Jebelli, Founder', source_url: GYROS_URL }, { kind: 'email', connector: 'discover', value: 'michael.jebelli@luckygyros.co.uk', source_url: 'https://luckygyros.co.uk/contact', label: 'published on a public page' }] })
const PAGE_ROW = { confidence: null, icp: null, query: null, run_budget: null, human_confirmed_at: null }

test('real page (Lucky Gyros): the byline is the day the SOURCE was published; the event date stays unknown; the lead is held for review, not ready', async () => {
  for (const signal_date of ['2026-08-20', '2026-08-24', null]) {
    const c = await checkLead(gyros({ signal_date }), [], serve({ [GYROS_URL]: GYROS_HTML }), 2_000, NOW)
    assert.equal(c.proof, 'confirmed'); assert.equal(c.quote_on_page, true)
    assert.equal(c.source_published, '2026-08-20', `signal_date ${signal_date}`)
    assert.equal(c.date, null, 'published 20 August for an opening on 24 August: the publication day is not the event date')
    assert.equal(c.date_on_page, false)
    assert.equal(publishedOnly(c), true, 'the runner sends it to review')
    const row = asReview(c)
    assert.equal(row.event_date, null); assert.equal(row.date_status, 'undated'); assert.equal(row.event_date_proof, null)
    assert.match(row.timing_note ?? '', /^source_published: the proof page prints 2026-08-20 as the day it was published\. It does not state the day of the event\.$/)
    assert.equal(discoverState(row as never), 'review')
    assert.equal(discoverProofHold(row as never, NOW), 'The source page prints the date 2026-08-20. dazl has not confirmed that date, and the page does not give the day of the event itself. Open the source under Needs your review and check the timing yourself.')
    assert.ok(discoverMissing(row as never).includes('the day of the event itself (the source page prints 2026-08-20, not confirmed)'))
    assert.equal(reviewTimingCopy("dazl couldn't confirm the signal on the source page. Review the evidence before using this lead.", row.timing_note), 'The source page prints the date 2026-08-20. dazl has not confirmed that date, and the page does not give the day of the event itself. Read the source and check the timing before you use this lead.')
    // the draft gate: held until the person has checked the source
    assert.equal(currentnessHeldFromRow({ ...PAGE_ROW, ...row } as never, NOW, () => false, () => false), true)
  }
})

test('the person\'s check is what frees it: confirmed, the same lead is usable; unconfirmed again, it is held again (no dead end)', async () => {
  const row = asReview(await checkLead(gyros(), [], serve({ [GYROS_URL]: GYROS_HTML }), 2_000, NOW))
  const confirmed = { ...row, review_reason: null, human_confirmed_from: 'source_review_required', human_confirmed_at: NOW_S }
  assert.equal(discoverProofHold(confirmed as never, NOW), null)
  assert.equal(discoverState(confirmed as never), 'ready_email')
  assert.equal(currentnessHeldFromRow({ ...PAGE_ROW, ...confirmed } as never, NOW, () => false, () => false), false)
  // the same row never checked by a person, and not in review either (cannot be written by the runner; fail closed all the same)
  const bare = { ...row, review_reason: null }
  assert.equal(discoverState(bare as never), 'research')
  assert.equal(currentnessHeldFromRow({ ...PAGE_ROW, ...bare } as never, NOW, () => false, () => false), true)
  // a confirmation of some other hold never lends the publication day
  assert.equal(currentnessHeldFromRow({ ...PAGE_ROW, ...confirmed, human_confirmed_from: 'condition_contradicted' } as never, NOW, () => false, () => false), true)
})

test('synthetic page (the second walk page), read by the reader as text with the site refusing dazl: the lone date counts because the search index dates the page to the same day', async () => {
  const seen: SeenPage[] = [{ url: NEWS_URL, title: 'Harbourline Restaurant Group prepares to open city centre site next month', page_age: 'October 15, 2026', text: READER_TEXT }]
  const c = await checkLead(news(), seen, serve({ [NEWS_URL]: NEWS_HTML }, 403), 2_000, NOW)
  assert.equal(c.proof, 'confirmed')
  assert.equal(c.source_published, '2026-10-15')
  assert.equal(c.date, null, 'neither the index day nor the publication day is stored as the event date')
  assert.equal(c.date_on_page, false)
  const row = asReview(c)
  assert.equal(discoverState(row as never), 'review')
  assert.doesNotMatch(row.timing_note ?? '', /prints no date/)
  // the same text when the index gives no day, or another day: a lone date beside a capitalised line is nobody's
  for (const page_age of [null, 'October 12, 2026']) {
    const other = await checkLead(news(), [{ ...seen[0], page_age }], serve({ [NEWS_URL]: NEWS_HTML }, 403), 2_000, NOW)
    assert.equal(other.source_published, undefined, String(page_age))
  }
})

// ---- what a publication line is, and is not ----
const BODY = 'The article begins here and runs on for a whole sentence.'
test('publishedLineDay: bylines in the forms pages print, in the header above the first paragraph', () => {
  for (const [line, day] of [
    ['20 August 2026 by Rhiannon Ingle', '2026-08-20'], ['25 JUNE 2026 / BY NEIL SOWERBY', '2026-06-25'], ['By Dana Ruiz on August 20, 2026', '2026-08-20'],
    ['Published: Thursday, 20 August 2026, 10:30 am', '2026-08-20'], ['Posted on August 20, 2026 by Dana Ruiz-O’Neil | 4 min read', '2026-08-20'],
    ['By Dana Ruiz · 2026-08-20', '2026-08-20'], ['**Published:** 15 Oct 2026', '2026-10-15'], ['First published 20th August 2026 at 09.15 BST', '2026-08-20'],
  ] as [string, string][]) assert.equal(publishedLineDay(['Headline here', line, BODY, 'More text follows here.'].join('\n'), '2026-12-08'), day, line)
})

test('publishedLineDay: a date alone on its line counts only when the search index dates the page to the same day; no line beside it is proof', () => {
  const lone = (beside: string) => `Headline here\nOctober 15 2026\n${beside}\n${BODY}`
  assert.equal(publishedLineDay(lone('Nell Hodgkin'), '2026-12-08'), null, 'a capitalised line is not an author')
  assert.equal(publishedLineDay(lone('North West'), '2026-12-08'), null)
  for (const by of ['By Nell Hodgkin', 'By Popular Demand', 'By Appointment Only', 'By The Numbers', 'By Getty Images'])
    assert.equal(publishedLineDay(lone(by), '2026-12-08'), null, `${by}: a "By" line beside a lone date is not proof of whose date it is`)
  assert.equal(publishedLineDay(lone('By Nell Hodgkin'), '2026-12-08', '2026-10-15'), '2026-10-15')
  assert.equal(publishedLineDay(lone('Nell Hodgkin'), '2026-12-08', '2026-10-15'), '2026-10-15', 'the search index dates the page to the same day')
  assert.equal(publishedLineDay(lone('Nell Hodgkin'), '2026-12-08', '2026-10-14'), null)
  assert.equal(publishedLineDay(`Tuesday, December 8, 2026\nBy Staff Writer\n${BODY}`, '2026-12-08', '2026-12-08'), null, 'today alone on a line is a masthead')
  for (const label of ['Last updated', 'Closing date', 'Deadline', 'Expires', 'Event date', 'Jane Doe says:', '3 comments', 'Updated'])
    for (const page of [`Headline here\n${label}\n3 December 2026\nBy Nell Hodgkin\n${BODY}`, `Headline here\n3 December 2026\n${label}\nBy Nell Hodgkin\n${BODY}`, `Headline\n${label}\nBy Nell Hodgkin\n3 December 2026\n${BODY}`])
      assert.equal(publishedLineDay(page, '2026-12-08'), null, label)
})

test('publishedLineDay: only the header. Nothing at or below the first paragraph, and nothing far above it', () => {
  assert.equal(publishedLineDay(`Headline here\n${BODY}\nPosted 3 December 2026 by Ann Lee`, '2026-12-08'), null, 'below the body')
  assert.equal(publishedLineDay(`Posted 3 December 2026 by Ann Lee\n${'Menu entry\n'.repeat(9)}Headline here\n${BODY}`, '2026-12-08'), null, 'far above the headline')
  assert.equal(publishedLineDay('Headline here\nPosted 3 December 2026 by Ann Lee\nShort lines only', '2026-12-08'), null, 'no article body at all')
})

test('publishedLineDay: a line that says anything else is not a byline', () => {
  for (const line of [
    'Updated 20 August 2026', 'Last modified: 20 August 2026', '© 20 August 2026 Example Ltd', 'Opens 20 August 2026', 'Closing date: 20 August 2026', 'Date: 20 August 2026',
    'Apply by 20 August 2026', 'Lucky Gyros opened on 20 August 2026', 'Valid until 20 August 2026', '20 August 2026 by the canal', 'From 20 August 2026', 'On 20 August 2026',
    '08/10/2026 by Ann Lee', '20 August 2026 to 24 August 2026', '20–24 August 2026 by Ann Lee', 'Updated by Jane Doe on 20 August 2026', '20 August by Ann Lee',
  ]) assert.equal(publishedLineDay(`Headline here\n${line}\n${BODY}`, '2026-12-08'), null, line)
})

test('publishedLineDay: a future day is rejected; more than one candidate day anywhere on the page is rejected; the same day twice is one day', () => {
  assert.equal(publishedLineDay(`Headline\n9 December 2026 by Ann Lee\n${BODY}`, '2026-12-08'), null, 'tomorrow')
  assert.equal(publishedLineDay(`Headline\n8 December 2026 by Ann Lee\n${BODY}`, '2026-12-08'), '2026-12-08', 'a byline that says today is a byline')
  assert.equal(publishedLineDay(`Headline\n1 December 2026 by Ann Lee\n${BODY}\nRelated\nBy Bob Roe · 2 November 2026`, '2026-12-08'), null, 'a teaser disagrees')
  assert.equal(publishedLineDay(`Headline\n1 December 2026 by Ann Lee\n${BODY}\nMore stories\nBob Roe\n30 November 2026`, '2026-12-08'), null, 'a lone date beside a name below disagrees')
  assert.equal(publishedLineDay(`Headline\nPosted 1 December 2026 by Ann Lee\nOriginally published 4 March 2023\n${BODY}`, '2026-12-08'), null, 'a repost')
  assert.equal(publishedLineDay(`Headline\n14 October 2026 by Ann Lee\n${BODY}\nPosted 14 October 2026 by Ann Lee`, '2026-12-08'), '2026-10-14')
})

test('publishedLineDay (second review): a line above the headline, a listing\'s first teaser, an organiser, a reprint, a label two lines away', () => {
  const about = (t: string) => /larkmoor dental/i.test(t)
  const P = 'Larkmoor Dental is opening a second clinic in Leeds, the company said.'
  assert.equal(publishedLineDay(`Larkmoor news\nPosted 1 December 2026 by Ann Lee\n${P}`, '2026-12-08', null, about), '2026-12-01', 'baseline')
  assert.equal(publishedLineDay(`Larkmoor news\nPosted 1 December 2026 by Ann Lee\nAnn Lee\nWrite a comment\n${P}`, '2026-12-08', null, about), '2026-12-01', 'an author line and a comment control may stand between')
  assert.equal(publishedLineDay(`Latest\nBrindle Works wins award\nPosted 5 December 2026 by Admin Team\nLarkmoor news\n${P}`, '2026-12-08', null, about), null, 'a headline stands between the line and the article: the line is a ticker\'s')
  assert.equal(publishedLineDay(`We value your privacy\nPosted 1 January 2026\nAccept All\nLarkmoor news\n${P}`, '2026-12-08', null, about), null, 'a cookie notice')
  assert.equal(publishedLineDay(`News\nBrindle Works wins award\nPosted 5 December 2026 by Admin Team\nBrindle Works has won a regional award for its new training scheme this year.\nLarkmoor to open\n${P}`, '2026-12-08', null, about), null, 'neither the headline nor the first paragraph names the company')
  assert.equal(publishedLineDay(`Clinic launch evening\n12 November 2026 by Larkmoor Dental\n${P}`, '2026-12-08', null, about), null, 'the "author" is the company: an organiser')
  assert.equal(publishedLineDay(`Larkmoor news\nAs first reported elsewhere\nPosted 2 March 2026 by Old Reporter\n${P}`, '2026-12-08', null, about), null)
  assert.equal(publishedLineDay(`Larkmoor news\nPosted 1 December 2026 by Ann Lee\nThis article first appeared in our 2019 archive.\n${P}`, '2026-12-08', null, about), null, 'a reprint')
  assert.equal(publishedLineDay(`Larkmoor news\nPosted 3 December 2026\nAnn Lee\nUpdated\n${P}`, '2026-12-08', null, about), null, 'a label two lines below')
})

// ---- the guards in the proof check ----
const Q = 'Larkmoor Dental is opening a second clinic in Leeds'
const stub = (text: string, o: Partial<DiscoveredLead> = {}, page_age: string | null = null) => {
  const url = 'https://news.example.com/item'
  const lead: DiscoveredLead = { company: 'Larkmoor Dental', domain: null, signal: 'opening a second clinic', signal_date: null, evidence_url: url, evidence_quote: Q,
    person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '', ...o }
  return checkLead(lead, [{ url, title: 'Larkmoor Dental', page_age, text }], serve({}), 2_000, NOW)
}
const SAID = `${Q}, the company said in a statement.`

test('baseline: a header byline above the quoted sentence gives the source\'s day and no event date', async () => {
  const c = await stub(`Larkmoor news\n14 October 2026 by Ann Lee\n${SAID}`)
  assert.equal(c.proof, 'confirmed'); assert.equal(c.source_published, '2026-10-14'); assert.equal(c.date, null); assert.equal(c.date_on_page, false)
  const s = discoveredLead(c, NOW_S)
  assert.equal(s.event_date, null); assert.equal(s.date_status, 'undated'); assert.equal(s.event_date_proof, null)
})

test('rival dates (GetFoolish/dazl-qa#16, #2179): two or more other dates by the quote, and the byline may be another item\'s: nothing is taken from it', async () => {
  const c = await stub(`Larkmoor news\n14 October 2026 by Ann Lee\n${Q}, the company said. The lease was signed on 3 March 2026 and the fit-out began on 9 June 2026.`)
  assert.equal(c.proof, 'confirmed'); assert.equal(c.quote_on_page, true)
  assert.equal(c.source_published, undefined)
  assert.equal(publishedOnly(c), false)
  // one other date by the quote is not a conflict
  const one = await stub(`Larkmoor news\n14 October 2026 by Ann Lee\n${Q}, the company said. The lease was signed on 3 March 2026 after long talks.`)
  assert.equal(one.source_published, '2026-10-14')
})

test('rival dates when the quote is NOT on the page: two or more other dates anywhere on it and the byline is not taken', async () => {
  const { withPublishedLine } = await import('../lib/discover/check.ts')
  const base = { ...(await stub(`Larkmoor news\n14 October 2026 by Ann Lee\n${SAID}`)), source_published: undefined, evidence_quote: 'Larkmoor Dental has confirmed plans for another clinic in Yorkshire' }
  const far = '\n' + 'A filler sentence that runs on with nothing to say at all.\n'.repeat(40)
  const listing = `Larkmoor news\n14 October 2026 by Ann Lee\n${SAID}${far}An item dated 1 May 2026 follows here in the list.${far}Another item dated 2 June 2026 follows here in the list.`
  assert.equal(withPublishedLine(base as never, listing, NOW).source_published, undefined, 'quote absent, two other dates on the page')
  assert.equal(withPublishedLine(base as never, `Larkmoor news\n14 October 2026 by Ann Lee\n${SAID}${far}An item dated 1 May 2026 follows here in the list.`, NOW).source_published, '2026-10-14', 'one other date is not a conflict')
  // with the quote on the page, far-away dates are not rivals: the rule measures from the quote
  assert.equal(withPublishedLine({ ...base, evidence_quote: Q } as never, listing, NOW).source_published, '2026-10-14')
})

test('guard: an "Updated" line, or a news index with several days, still dates nothing', async () => {
  for (const text of [`Larkmoor news\nUpdated 14 October 2026\n${SAID}`, `Latest\n3 November 2026\nBrindle Works wins an award for its new plant.\n14 October 2026\n${SAID}\n28 September 2026\nOsprey Freight names a finance chief.`]) {
    const c = await stub(text); assert.equal(c.date, null); assert.equal(c.source_published, undefined)
  }
})

test('guard: a quote that itself names an earlier year is old news republished: the byline is not taken', async () => {
  const c = await stub(`Archive\n14 October 2026 by Ann Lee\nIn 2019 ${SAID}`, { evidence_quote: `In 2019 ${Q}` })
  assert.equal(c.date, null); assert.equal(c.source_published, undefined)
})

test('guard: a byline in the future, or older than the reason-age limit, is not taken', async () => {
  for (const day of ['20 December 2026', '14 October 2024']) {
    const c = await stub(`News\n${day} by Ann Lee\n${SAID}`)
    assert.equal(c.date, null); assert.equal(c.source_published, undefined, day)
  }
})

test('guard: a hiring lead is dated by its posting, never by an article byline', async () => {
  const url = 'https://larkmoor.example.com/careers/dental-nurse'
  const lead: DiscoveredLead = { company: 'Larkmoor Dental', domain: null, signal: 'Hiring a dental nurse', signal_date: null, evidence_url: url, evidence_quote: 'Larkmoor Dental is hiring a dental nurse in Leeds',
    person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '' }
  const c = await checkLead(lead, [{ url, title: 'Dental nurse', page_age: null, text: 'Careers\n14 October 2026 by Ann Lee\nLarkmoor Dental is hiring a dental nurse in Leeds, the practice said today.' }], serve({}), 2_000, NOW)
  assert.equal(c.date, null); assert.equal(c.source_published, undefined)
})

test('guard: a day the page itself gives for the event (an age, or a date in the event sentence) stands, and the byline adds nothing', async () => {
  const aged = await stub(`News\n20 October 2026 by Ann Lee\n${Q}, announced 3 days ago.`, { evidence_quote: `${Q}, announced 3 days ago` })
  assert.equal(aged.date, '2026-12-05'); assert.equal(aged.source_published, undefined)
  const bound = await stub(`News\n20 October 2026 by Ann Lee\nOn 14 October 2026 ${SAID}`, { signal_date: '2026-10-14' })
  assert.equal(bound.date, '2026-10-14'); assert.equal(bound.date_on_page, true); assert.equal(bound.source_published, undefined)
})

test('typed markup is the trusted signal that verifies a day; a byline beside it changes nothing', async () => {
  const url = 'https://news.example.com/item'
  const html = `<html><head><script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2026-10-14T08:00:00Z"}</script></head><body><h1>Larkmoor news</h1><p>14 October 2026 by Ann Lee</p><p>${SAID}</p></body></html>`
  const lead: DiscoveredLead = { company: 'Larkmoor Dental', domain: null, signal: 'opening a second clinic', signal_date: null, evidence_url: url, evidence_quote: Q, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '' }
  const c = await checkLead(lead, [], serve({ [url]: html }), 2_000, NOW)
  assert.equal(c.date, '2026-10-14'); assert.equal(c.date_on_page, true); assert.equal(c.source_published, undefined)
  assert.equal(discoveredLead(c, NOW_S).event_date_proof, 'page_structured')
})
