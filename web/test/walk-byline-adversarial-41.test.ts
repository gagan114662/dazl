// GetFoolish/dazl-qa#41: the independent review of PR #2190 broke the first printed-byline reader with these twenty pages. Each made it
// take a date that is not the article's publication day (a sidebar teaser, a comment, an event block, a table, a footer, an "Updated"
// line, a masthead, a range, a future day), and the lead was then stored with a VERIFIED date. They are kept here as written.
// For every one: the lead gets no date, nothing verified, and no publication day. Case 18 has a genuine header byline, which the
// reader alone may read; the lead still takes nothing from it, because the quote is not on the page and other dates are.
// No network (stub fetch), no model, no key.
import test from 'node:test'
import assert from 'node:assert/strict'
import { publishedLineDay } from '../lib/discover/published-line.ts'
import { checkLead } from '../lib/discover/check.ts'
import { discoveredLead, publishedOnly } from '../lib/scan/runner.ts'
const NOW = new Date('2026-12-08T16:00:00Z'), T = '2026-12-08'
const Q = 'Larkmoor Dental is opening a second clinic in Leeds'
const body = `${Q}, the company said. It will have six chairs.`
const cases: [string, string][] = [
  ['01 sidebar single teaser, article undated', `Larkmoor news\n${body}\nLatest news\nBrindle Works wins award\n5 December 2026 by Admin Team`],
  ['02 single comment (name, date)', `Larkmoor news\n${body}\nComments\nJane Doe\n3 December 2026\nGreat news for Leeds!`],
  ['03 event block: bare date between capitalised lines', `Larkmoor news\n${body}\nLaunch Party\n12 November 2026\nCity Hall`],
  ['04 event "Date:" label', `Larkmoor news\n${body}\nDate: 12 November 2026\nVenue: City Hall`],
  ['05 "Updated" two lines above', `Larkmoor news\nUpdated\nJane Doe\n3 December 2026\n${body}`],
  ['06 masthead yesterday (US site, UTC next day) beside nav', `Monday, December 7, 2026\nNorth West\nLarkmoor news\n${body}`],
  ['07 date range 20–24 August 2026 by X', `Larkmoor news\n20–24 August 2026 by Ann Lee\n${body}`],
  ['08 ambiguous 03/04/2026 by X', `Larkmoor news\n03/04/2026 by Ann Lee\n${body}`],
  ['09 year-less', `Larkmoor news\n20 August by Ann Lee\n${body}`],
  ['10 French / German', `Larkmoor news\nPublié le 20 août 2026 par Jean Dupont\n20. August 2026 von Hans Meier\n${body}`],
  ['11 own byline + one teaser disagree', `Larkmoor news\n1 December 2026 by Ann Lee\n${body}\nRelated\nBy Bob Roe · 2 November 2026`],
  ['12 footer notice 3000 lines down', `Larkmoor news\n${body}\n${'filler line of text here.\n'.repeat(3000)}Posted 1 December 2026 by Web Team`],
  ['13 tomorrow byline', `Larkmoor news\n9 December 2026 by Ann Lee\n${body}`],
  ['14 officers table name/date', `Larkmoor news\n${body}\nOfficers\nJohn Smith\n12 March 2026\nDirector`],
  ['15 "Updated by Jane Doe on"', `Larkmoor news\nUpdated by Jane Doe on 3 December 2026\n${body}`],
  ['16 "Last updated" AFTER date', `Larkmoor news\nSign In\n3 December 2026\nLast updated\n${body}`],
  ['17 copyright', `Larkmoor news\n${body}\n© 3 December 2026 Example Ltd\nCopyright 2026`],
  ['18 quote NOT on page, listing with 3 dates far apart but one byline', `Larkmoor news\nPosted 3 December 2026 by Ann Lee\nLarkmoor Dental plans a second clinic. Leeds site. 1 May 2026 and 2 June 2026 and 3 July 2026 were other dates.`],
  ['19 old article, "Posted" is repost date, updated shown', `Larkmoor news\nPosted 1 December 2026 by Ann Lee\nOriginally published 4 March 2023\n${body}`],
  ['20 teaser date/author for other article + own "Updated"', `Larkmoor news\nUpdated 1 June 2025\n${body}\nMore stories\nOsprey Freight names chief\nBob Roe\n30 November 2026`],
]
for (const [name, text] of cases) test(`adversarial ${name}`, async () => {
  const raw = publishedLineDay(text, T)
  if (!name.startsWith('18 ')) assert.equal(raw, null, 'the reader takes no day from this page')
  const url = 'https://news.example.com/item'
  const lead = { company: 'Larkmoor Dental', domain: null, signal: 'opening a second clinic', signal_date: null, evidence_url: url, evidence_quote: Q, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '' }
  const c = await checkLead(lead as never, [{ url, title: 'Larkmoor Dental', page_age: null, text }], (async () => new Response('x', { status: 404 })) as never, 2000, NOW)
  const s = discoveredLead(c, Math.floor(NOW.getTime() / 1000))
  assert.equal(c.date, null); assert.equal(c.date_on_page, false); assert.equal(c.source_published, undefined); assert.equal(publishedOnly(c), false)
  assert.equal(s.event_date, null); assert.equal(s.event_date_proof, null); assert.notEqual(s.date_status, 'verified')
  assert.doesNotMatch(s.timing_note ?? '', /^source_published/)
})
