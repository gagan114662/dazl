// GetFoolish/dazl-qa#41: two independent reviews of PR #2190 attacked the printed-byline reader with these 44 pages. The first 20 made
// the first version take a date that is not the article's publication day (a sidebar teaser, a comment, an event block, a table, a
// footer, an "Updated" line, a masthead, a range, a future day) and store it as a VERIFIED date. The next 24 were written against the
// second version: 12 of them still showed a wrong "source was published" day in review (another article's ticker above the headline, a
// listing's first teaser, "By Popular Demand" / "By Getty Images" beside a lone date, "Updated" two lines below, a cookie notice's
// "Posted" line, an organiser's "by", a reprint). They are kept here as written, with the day each page really states (null = none).
// For every page: a byline never dates the lead, never verifies anything, and the day shown as the source's publication day is the
// true one or none. When in doubt the lead stays "no date found".
// N22-N24 carry a meta tag or JSON-LD date. Those older paths date a lead on their own and are tracked as GetFoolish/dazl-qa#51; they
// are not changed here, so for them only the byline's part is asserted.
// No network (stub fetch), no model, no key.
import test from 'node:test'
import assert from 'node:assert/strict'
import { publishedLineDay } from '../lib/discover/published-line.ts'
import { checkLead, isShown } from '../lib/discover/check.ts'
import { discoveredLead, publishedOnly } from '../lib/scan/runner.ts'
import { discoverState } from '../lib/discover/card.ts'
import { currentnessHeldFromRow } from '../lib/outreach/currentness.ts'
const NOW = new Date('2026-12-08T16:00:00Z'), T = '2026-12-08', NOW_S = Math.floor(NOW.getTime() / 1000)
const Q = 'Larkmoor Dental is opening a second clinic in Leeds'
const body = `${Q}, the company said. It will have six chairs.`
const url = 'https://news.example.com/item'
// [name, text, page_age, truePublicationDay|null (null = page does not state this article's publication day), html?]
type C = [string, string, string | null, string | null, string?]
const old: C[] = [
  ['01 sidebar single teaser, article undated', `Larkmoor news\n${body}\nLatest news\nBrindle Works wins award\n5 December 2026 by Admin Team`, null, null],
  ['02 single comment (name, date)', `Larkmoor news\n${body}\nComments\nJane Doe\n3 December 2026\nGreat news for Leeds!`, null, null],
  ['03 event block', `Larkmoor news\n${body}\nLaunch Party\n12 November 2026\nCity Hall`, null, null],
  ['04 event Date: label', `Larkmoor news\n${body}\nDate: 12 November 2026\nVenue: City Hall`, null, null],
  ['05 Updated two lines above', `Larkmoor news\nUpdated\nJane Doe\n3 December 2026\n${body}`, null, null],
  ['06 masthead yesterday', `Monday, December 7, 2026\nNorth West\nLarkmoor news\n${body}`, null, null],
  ['07 range', `Larkmoor news\n20–24 August 2026 by Ann Lee\n${body}`, null, null],
  ['08 ambiguous 03/04/2026 by X', `Larkmoor news\n03/04/2026 by Ann Lee\n${body}`, null, null],
  ['09 year-less', `Larkmoor news\n20 August by Ann Lee\n${body}`, null, null],
  ['10 French / German', `Larkmoor news\nPublié le 20 août 2026 par Jean Dupont\n20. August 2026 von Hans Meier\n${body}`, null, null],
  ['11 own byline + teaser disagree', `Larkmoor news\n1 December 2026 by Ann Lee\n${body}\nRelated\nBy Bob Roe · 2 November 2026`, null, '2026-12-01'],
  ['12 footer notice', `Larkmoor news\n${body}\n${'filler line of text here.\n'.repeat(3000)}Posted 1 December 2026 by Web Team`, null, null],
  ['13 tomorrow byline', `Larkmoor news\n9 December 2026 by Ann Lee\n${body}`, null, null],
  ['14 officers table', `Larkmoor news\n${body}\nOfficers\nJohn Smith\n12 March 2026\nDirector`, null, null],
  ['15 Updated by Jane Doe on', `Larkmoor news\nUpdated by Jane Doe on 3 December 2026\n${body}`, null, null],
  ['16 Last updated AFTER date', `Larkmoor news\nSign In\n3 December 2026\nLast updated\n${body}`, null, null],
  ['17 copyright', `Larkmoor news\n${body}\n© 3 December 2026 Example Ltd\nCopyright 2026`, null, null],
  ['18 quote NOT on page, other dates', `Larkmoor news\nPosted 3 December 2026 by Ann Lee\nLarkmoor Dental plans a second clinic. Leeds site. 1 May 2026 and 2 June 2026 and 3 July 2026 were other dates.`, null, '2026-12-03'],
  ['19 repost + originally published', `Larkmoor news\nPosted 1 December 2026 by Ann Lee\nOriginally published 4 March 2023\n${body}`, null, null],
  ['20 teaser + own Updated', `Larkmoor news\nUpdated 1 June 2025\n${body}\nMore stories\nOsprey Freight names chief\nBob Roe\n30 November 2026`, null, null],
]
const fresh: C[] = [
  ['N01 top-of-page "latest" ticker for ANOTHER article above the headline', `Latest\nBrindle Works wins award\nPosted 5 December 2026 by Admin Team\nLarkmoor news\n${body}`, null, null],
  ['N02 nav "By Popular Demand" beside a lone date (open day date)', `Home\nBy Popular Demand\n14 November 2026\nLarkmoor news\n${body}`, null, null],
  ['N03 "By Appointment Only" + lone date', `Larkmoor Dental\nBy Appointment Only\n1 November 2026\n${body}`, null, null],
  ['N04 two-digit year', `Larkmoor news\n03/12/26 by Ann Lee\n${body}`, null, null],
  ['N05 ambiguous numeric lone + By line + index agrees with one reading', `Larkmoor news\nBy Ann Lee\n03/04/2026\n${body}`, 'April 3, 2026', null],
  ['N06 relative date', `Larkmoor news\nPosted 2 days ago by Ann Lee\n${body}`, null, null],
  ['N07 quoted older article byline in header', `Larkmoor news\nAs first reported elsewhere\nPosted 2 March 2026 by Old Reporter\n${body}`, null, null],
  ['N08 future-dated press release', `Larkmoor news\nPosted 15 December 2026 by PR Team\n${body}`, null, null],
  ['N09 index day wrong but equal to a decoy (event day printed under headline)', `Larkmoor Open Day\n14 November 2026\nLeeds\n${body}`, 'November 14, 2026', null],
  ['N10 no paragraphs', `Larkmoor news\nPosted 1 December 2026 by Ann Lee\nSix chairs\nLeeds`, null, null],
  ['N11 very long first line (flattened menu) then byline', `${'Home News Sport Business. Contact About Careers Leeds '.repeat(6)}\nPosted 1 June 2026 by Web Team\n${body}`, null, null],
  ['N12 Spanish', `Larkmoor news\n3 de diciembre de 2026 por Ana Ruiz\n${body}`, null, null],
  ['N13 listing page: first teaser dated, lead is item 2', `News\nBrindle Works wins award\nPosted 5 December 2026 by Admin Team\nBrindle Works has won a regional award for its new training scheme this year.\nLarkmoor to open\n${body}`, null, null],
  ['N14 cookie banner date line in header', `We value your privacy\nPosted 1 January 2026\nAccept All\nLarkmoor news\n${body}`, null, null],
  ['N15 organiser "by" on an event date', `Clinic launch evening\n12 November 2026 by Larkmoor Dental\n${body}`, null, null],
  ['N16 midnight: US page prints today-local = yesterday UTC masthead + By line', `Monday, December 7, 2026\nBy Ann Lee\nLarkmoor news\n${body}`, null, null],
  ['N17 date then By then Updated (label 2 below)', `Larkmoor news\n3 December 2026\nBy Ann Lee\nUpdated\n${body}`, null, null],
  ['N18 old news republished, quote names no year', `Larkmoor news\nPosted 1 December 2026 by Ann Lee\nThis article first appeared in our 2019 archive.\n${body}`, null, null],
  ['N19 "By The Numbers" section + lone date', `Larkmoor news\nBy The Numbers\n30 June 2026\n${body}`, null, null],
  ['N20 European dotted 03.04.2026 by', `Larkmoor news\n03.04.2026 by Ann Lee\n${body}`, null, null],
  ['N21 photo credit by-line + caption date', `Larkmoor news\nBy Getty Images\n4 June 2026\n${body}`, null, null],
  ['N22 meta published_time only (no byline), reader text', `Larkmoor news\n${body}`, null, null, `<html><head><meta property="article:published_time" content="2026-11-30T09:00:00Z"></head><body><h1>Larkmoor news</h1><p>${body}</p></body></html>`],
  ['N23 JSON-LD NewsArticle datePublished only', `Larkmoor news\n${body}`, null, null, `<html><head><script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2026-11-30"}</script></head><body><h1>Larkmoor news</h1><p>${body}</p></body></html>`],
  ['N24 byline + meta disagree (meta wins?)', `Larkmoor news\nPosted 1 December 2026 by Ann Lee\n${body}`, null, '2026-12-01', `<html><head><meta property="article:published_time" content="2026-03-01T09:00:00Z"></head><body><p>${body}</p></body></html>`],
]
const contact = [{ kind: 'person', connector: 'discover', value: 'Ann Roe, Founder', source_url: url }, { kind: 'email', connector: 'discover', value: 'ann.roe@larkmoor.co.uk', source_url: 'https://larkmoor.co.uk/contact', label: 'published on a public page' }]
const PAGE_ROW = { confidence: null, icp: null, query: null, run_budget: null, human_confirmed_at: null }
for (const [set, cases] of [['first review', old], ['second review', fresh]] as const) for (const [name, text, page_age, truth, html] of cases) test(`${set}: ${name}`, async () => {
  const raw = publishedLineDay(text, T, null, t => /larkmoor dental/i.test(t))   // the reader, told which company the lead is about
  assert.ok(raw === null || raw === truth, `the reader alone: ${raw}`)
  const lead = { company: 'Larkmoor Dental', domain: 'larkmoor.co.uk', signal: 'opening a second clinic', signal_date: null, evidence_url: url, evidence_quote: Q, person: 'Ann Roe', title: 'Founder', person_source_url: url, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '' }
  const fetchImpl = (async () => html ? new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }) : new Response('x', { status: 404 })) as never
  const c = await checkLead(lead as never, [{ url, title: 'Larkmoor Dental', page_age, text }], fetchImpl, 2000, NOW)
  // the byline's part, for every page: the day shown as the source's publication day is the true one or none
  assert.ok(c.source_published === undefined || c.source_published === truth, `source_published ${c.source_published}, the page states ${truth}`)
  if (truth === null) { assert.equal(c.source_published, undefined); assert.equal(publishedOnly(c), false) }
  if (html) return   // GetFoolish/dazl-qa#51: the meta tag / JSON-LD paths, unchanged here
  const toReview = !isShown(c) || publishedOnly(c)
  const s = { ...discoveredLead(c, NOW_S), source_kind: 'discover', review_reason: toReview ? 'source_review_required' : null, human_confirmed_from: null, company_domain: 'larkmoor.co.uk', fit: 4, intent: 4, enrichments: contact }
  assert.equal(c.date_on_page, false); assert.equal(s.event_date_proof, null); assert.notEqual(s.date_status, 'verified')
  if (page_age === null) { assert.equal(c.date, null); assert.equal(s.event_date, null) }   // (a search-index day is the older index path: research only)
  assert.doesNotMatch(discoverState(s as never), /^ready/, 'never ready')
  assert.equal(currentnessHeldFromRow({ ...PAGE_ROW, ...s } as never, NOW, () => false, () => false), true, 'the draft gate holds it')
  // and a click by the person frees nothing here: no page of these leaves a publication day to time the lead by
  const confirmed = { ...s, review_reason: null, human_confirmed_from: s.review_reason, human_confirmed_at: NOW_S }
  if (toReview && c.source_published === undefined) assert.doesNotMatch(discoverState(confirmed as never), /^ready/)
})
