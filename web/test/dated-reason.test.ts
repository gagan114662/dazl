// The dated reason to contact a buyer now: a public item about that organisation, its source link and its day. The model proposes
// it; code keeps it only when the quote is on the fetched page, the page is about that organisation, and the day is established from
// that same page (its own typed markup, or a date printed by the item) inside the window. A model's claim alone is never a date.
import test from 'node:test'
import assert from 'node:assert/strict'
import { checkDatedReason, type ReasonPage } from '../lib/search/dated-reason.ts'
import { DATED_REASON_WINDOW_DAYS_DEFAULT, datedReasonWindowDays, daysBesideQuote } from '../lib/discover/reason-dates.ts'

const NOW = new Date('2026-12-13T12:00:00Z')
const lead = { company: 'Northfield Supply', domain: 'northfield.example' }
const names = ['Northfield Supply']
const opts = { now: NOW, windowDays: 90 }
const OWN = 'https://northfield.example/news/a-second-warehouse/'
const QUOTE = 'Northfield Supply has opened a second warehouse to shorten delivery times for its customers.'
const posting = (day: string, extra: Record<string, unknown> = {}) => JSON.stringify({ '@context': 'https://schema.org', '@type': 'BlogPosting', headline: 'A second warehouse', datePublished: `${day}T09:00:00+00:00`, mainEntityOfPage: { '@id': OWN }, ...extra })
const ownPost = (day: string, over: Partial<ReasonPage> = {}): ReasonPage => ({ url: OWN, title: 'A second warehouse | Northfield Supply', text: `A second warehouse ${QUOTE} Read more about our services.`, published: day, structured: [posting(day)], ...over })
const claim = (over: Partial<{ reason: string; quote: string; url: string; day: string | null }> = {}) => ({ reason: 'Opened a second warehouse to shorten delivery times.', quote: QUOTE, url: OWN, day: '2026-11-20', ...over })

test('the window is one setting, 90 days by default, and never wider than the reason-age limit', () => {
  assert.equal(DATED_REASON_WINDOW_DAYS_DEFAULT, 90)
  assert.equal(datedReasonWindowDays({}), 90)
  assert.equal(datedReasonWindowDays({ DAZL_DATED_REASON_DAYS: '30' }), 30)
  assert.equal(datedReasonWindowDays({ DAZL_DATED_REASON_DAYS: 'soon' }), 90)
  assert.equal(datedReasonWindowDays({ DAZL_DATED_REASON_DAYS: '0' }), 90)
  assert.equal(datedReasonWindowDays({ DAZL_DATED_REASON_DAYS: '400' }), 365)
  assert.equal(datedReasonWindowDays({ DAZL_DATED_REASON_DAYS: '120', DAZL_REASON_MAX_AGE_DAYS: '60' }), 60)
})

test('the days printed beside a quote are read per place; a quote that is not on the page has no place', () => {
  const page = 'News December 9, 2026 Northfield Supply sponsors the harvest fair. Last updated November 1, 2026.'
  assert.deepEqual(daysBesideQuote(page, 'A sentence the page never prints at all'), [])
  const places = daysBesideQuote(page, 'Northfield Supply sponsors the harvest fair')
  assert.equal(places.length, 1)
  assert.deepEqual(places[0].map(d => d.day), ['2026-12-09', '2026-11-01'])
  assert.match(places[0][1].before, /last updated $/)
})

test('a post on the organisation\'s own site is dated by the typed node that names the page, with no date printed', () => {
  const v = checkDatedReason(lead, names, claim(), ownPost('2026-11-20'), opts)
  assert.equal(v.state, 'dated')
  assert.deepEqual(v.state === 'dated' && v.reason, { text: 'Opened a second warehouse to shorten delivery times.', quote: QUOTE, source_url: OWN, date: '2026-11-20', proof: 'page_structured', note: 'the page\'s own typed BlogPosting.datePublished states the day' })
})

test('the stored day is the page\'s, never the model\'s: another claimed day changes nothing, and no claimed day is needed', () => {
  for (const day of ['2026-11-25', null]) {
    const v = checkDatedReason(lead, names, claim({ day }), ownPost('2026-11-20'), opts)
    assert.equal(v.state === 'dated' && v.reason.date, '2026-11-20')
  }
})

test('a day the model claims and the page neither prints nor declares is never stored: the item is kept without a date', () => {
  const v = checkDatedReason(lead, names, claim(), ownPost('2026-11-20', { published: null, structured: [] }), opts)
  assert.equal(v.state, 'undated')
  assert.deepEqual(v.state === 'undated' && [v.reason.date, v.reason.proof, v.reason.source_url, v.reason.quote], [null, null, OWN, QUOTE])
})

test('a quote that is not on the fetched page is refused whatever the page declares', () => {
  const v = checkDatedReason(lead, names, claim({ quote: 'Northfield Supply has opened a third warehouse beside the harbour this autumn.' }), ownPost('2026-11-20'), opts)
  assert.equal(v.state, 'refused')
  assert.match(v.state === 'refused' ? v.why : '', /quote/)
})

test('an item older than the window is refused, and the same item passes a caller\'s wider window', () => {
  const old = ownPost('2026-08-01')
  const v = checkDatedReason(lead, names, claim({ day: '2026-08-01' }), old, opts)
  assert.equal(v.state, 'refused')
  assert.match(v.state === 'refused' ? v.why : '', /2026-08-01.*134 days/)
  assert.equal(checkDatedReason(lead, names, claim({ day: '2026-08-01' }), old, { now: NOW, windowDays: 365 }).state, 'dated')
  // the last day inside the window counts; the next one does not
  assert.equal(checkDatedReason(lead, names, claim(), ownPost('2026-09-14'), opts).state, 'dated')
  assert.equal(checkDatedReason(lead, names, claim(), ownPost('2026-09-13'), opts).state, 'refused')
})

test('a day in the future is never stored', () => {
  const printed = ownPost('2026-12-20', { structured: [], published: null, text: `A second warehouse Published December 20, 2026 ${QUOTE}` })
  for (const page of [ownPost('2026-12-20'), printed]) {
    const v = checkDatedReason(lead, names, claim({ day: '2026-12-20' }), page, opts)
    assert.notEqual(v.state, 'dated')
    assert.equal(v.state === 'undated' ? v.reason.date : null, null)
  }
})

test('a "Published" line printed on the page dates the item when the markup says nothing', () => {
  const page = ownPost('2026-11-20', { published: null, structured: [], text: `A second warehouse Published November 20, 2026 by the team ${QUOTE}` })
  const v = checkDatedReason(lead, names, claim({ day: null }), page, opts)
  assert.deepEqual(v.state === 'dated' && [v.reason.date, v.reason.proof], ['2026-11-20', 'page_bound'])
})

test('an update, review or copyright stamp is the page\'s day, not the item\'s', () => {
  for (const stamp of ['Last updated November 20, 2026', 'Reviewed November 20, 2026', 'Copyright November 20, 2026']) {
    const page = ownPost('2026-11-20', { published: null, structured: [], text: `A second warehouse ${stamp} ${QUOTE}` })
    assert.equal(checkDatedReason(lead, names, claim(), page, opts).state, 'undated', stamp)
  }
})

test('press about the organisation: the day printed beside the quote dates it, on a page that names the organisation', () => {
  const press: ReasonPage = { url: 'https://dailyledger.example/business/second-warehouse', title: 'Second warehouse opens - Daily Ledger', text: 'Daily Ledger Business Northfield Supply opened a second warehouse on November 20, 2026, the company said. Subscribe to our newsletter.', published: null, structured: [] }
  const quote = 'Northfield Supply opened a second warehouse on November 20, 2026, the company said.'
  const v = checkDatedReason(lead, names, claim({ quote, url: press.url }), press, opts)
  assert.deepEqual(v.state === 'dated' && [v.reason.date, v.reason.proof, v.reason.source_url], ['2026-11-20', 'page_bound', press.url])
  // two days in the one statement: the page ties both to the organisation, so the item's own day must be named, and is then checked
  const two = { ...press, text: 'Daily Ledger Business November 20, 2026 - Northfield Supply today reported results for the quarter ended September 30, 2026. Subscribe.' }
  const twoQuote = 'Northfield Supply today reported results for the quarter ended September 30, 2026.'
  const unnamed = checkDatedReason(lead, names, claim({ quote: twoQuote, url: press.url, day: null }), two, opts)
  assert.match(unnamed.state === 'undated' ? unnamed.why : '', /more than one day.*2026-11-20/)
  assert.equal((r => r.state === 'dated' && r.reason.date)(checkDatedReason(lead, names, claim({ quote: twoQuote, url: press.url, day: '2026-11-20' }), two, opts)), '2026-11-20')
  // the only day printed there is the item's whether the model named it, named another, or named none
  for (const day of [null, '2026-11-02']) assert.equal((r => r.state === 'dated' && r.reason.date)(checkDatedReason(lead, names, claim({ quote, url: press.url, day }), press, opts)), '2026-11-20')
  // the same page says nothing about another organisation
  const other = checkDatedReason({ company: 'Harbour Lane Dental', domain: 'harbourlane.example' }, ['Harbour Lane Dental'], claim({ quote, url: press.url }), press, opts)
  assert.equal(other.state, 'refused')
  assert.match(other.state === 'refused' ? other.why : '', /organisation/)
})

test('on someone else\'s page a day printed beside the quote counts only when the page ties it to this organisation', () => {
  const url = 'https://dailyledger.example/business/two-firms-expand'
  const text = 'Daily Ledger Business. Rival Towers signed a lease for a second site on November 20, 2026, its owner said. Elsewhere, Northfield Supply was mentioned in passing. Subscribe to our newsletter.'
  const page: ReasonPage = { url, title: 'Two firms expand - Daily Ledger', text, published: null, structured: [] }
  const quote = 'Elsewhere, Northfield Supply was mentioned in passing.'
  for (const day of ['2026-11-20', null]) {
    const v = checkDatedReason(lead, names, claim({ quote, url, day }), page, opts)
    assert.equal(v.state, 'undated', 'the neighbour\'s day is not this organisation\'s')
    assert.equal(v.state === 'undated' ? v.reason.date : 'x', null)
  }
  // the same words on the organisation's own website are its own item, and the day beside them is that item's
  const own = { ...page, url: 'https://northfield.example/news/in-the-press/' }
  assert.equal(checkDatedReason(lead, names, claim({ quote, url: own.url }), own, opts).state, 'dated')
  // a day the page states for this organisation in another sentence about the same thing still counts, wherever it stands
  const far = { ...page, text: `Northfield Supply opened a second warehouse this week. ${'The council met again to discuss parking. '.repeat(8)}Northfield Supply opened the second warehouse on November 20, 2026.` }
  const v = checkDatedReason(lead, names, claim({ quote: 'Northfield Supply opened a second warehouse this week.', url }), far, opts)
  assert.deepEqual(v.state === 'dated' && [v.reason.date, v.reason.proof], ['2026-11-20', 'page_bound'])
})

test('a statement that does not name the organisation counts on its own website only', () => {
  const text = 'We have moved Published November 20, 2026 We have moved to a larger unit on the east side of town.'
  const quote = 'We have moved to a larger unit on the east side of town.'
  const own: ReasonPage = { url: 'https://northfield.example/news/we-have-moved/', title: 'We have moved', text, published: null, structured: [] }
  assert.equal(checkDatedReason(lead, names, claim({ quote, url: own.url }), own, opts).state, 'dated')
  const elsewhere = { ...own, url: 'https://elsewhere.example/news/we-have-moved/' }
  assert.equal(checkDatedReason(lead, names, claim({ quote, url: elsewhere.url }), elsewhere, opts).state, 'refused')
  // a title that names it is enough on someone else's site
  assert.equal(checkDatedReason(lead, names, claim({ quote, url: elsewhere.url }), { ...elsewhere, title: 'Northfield Supply: we have moved' }, opts).state, 'dated')
  // with no website established, nothing is the organisation's own
  assert.equal(checkDatedReason({ company: 'Northfield Supply', domain: null }, names, claim({ quote, url: own.url }), own, opts).state, 'refused')
})

test('on a list of items the day beside the quote may be a neighbour\'s: it is not stored', () => {
  const list: ReasonPage = { url: 'https://northfield.example/news/', title: 'News | Northfield Supply', published: null, structured: [],
    text: 'News December 9, 2026 Northfield Supply sponsors the harvest fair November 17, 2026 Northfield Supply wins a utility refund for its tenants October 7, 2026 Northfield Supply hires a new dispatcher' }
  const v = checkDatedReason(lead, names, claim({ quote: 'Northfield Supply wins a utility refund for its tenants', url: list.url, day: '2026-11-17' }), list, opts)
  assert.equal(v.state, 'undated')
  assert.match(v.state === 'undated' ? v.why : '', /other dates/)
})

test('typed nodes of other items never date this page: several days and none names the page', () => {
  const rail = [JSON.stringify([{ '@type': 'BlogPosting', headline: 'Another post', datePublished: '2026-12-01', url: 'https://northfield.example/news/another-post/' }, { '@type': 'BlogPosting', headline: 'A third post', datePublished: '2026-11-10', url: 'https://northfield.example/news/a-third-post/' }])]
  assert.equal(checkDatedReason(lead, names, claim(), ownPost('2026-11-20', { published: null, structured: rail }), opts).state, 'undated')
  // ...and the node that names this page still dates it when a rail of other posts sits beside it
  const both = [rail[0], posting('2026-11-20')]
  const v = checkDatedReason(lead, names, claim(), ownPost('2026-11-20', { published: null, structured: both }), opts)
  assert.equal(v.state === 'dated' && v.reason.date, '2026-11-20')
})

test('a republished or backdated piece is not dated by its markup', () => {
  const page = ownPost('2026-11-20', { structured: [posting('2026-11-20', { dateModified: '2026-03-02T10:00:00+00:00' })] })
  const v = checkDatedReason(lead, names, claim(), page, opts)
  assert.equal(v.state, 'undated')
  assert.match(v.state === 'undated' ? v.why : '', /dateModified 2026-03-02.*republished or backdated/)
  // the same for an untyped stamp with a byline that agrees, when another node on the page is older than the window
  const stamped = ownPost('2026-11-20', { text: `A second warehouse November 20, 2026 ${QUOTE}`, structured: [JSON.stringify({ '@type': 'WebPage', datePublished: '2026-11-20', dateCreated: '2025-01-15' })] })
  assert.equal(checkDatedReason(lead, names, claim(), stamped, opts).state, 'undated')
})

test('a post written a few days before it was published (a scheduled post) is dated by its publication day', () => {
  // seen on a real site in the lane's probe: datePublished 26 Nov, dateModified 23 Nov. The piece is new either way.
  const page = ownPost('2026-11-26', { structured: [posting('2026-11-26', { dateModified: '2026-11-23T14:00:00+00:00' })] })
  const v = checkDatedReason(lead, names, claim({ day: '2026-11-26' }), page, opts)
  assert.deepEqual(v.state === 'dated' && [v.reason.date, v.reason.proof], ['2026-11-26', 'page_structured'])
  // an earlier stamp that is itself outside the window still holds the piece, at the window's edge exactly
  const edge = (modified: string) => checkDatedReason(lead, names, claim(), ownPost('2026-11-26', { structured: [posting('2026-11-26', { dateModified: modified })] }), opts).state
  assert.deepEqual([edge('2026-09-14'), edge('2026-09-13')], ['dated', 'undated'])
  const stamped = ownPost('2026-11-26', { text: `A second warehouse November 26, 2026 ${QUOTE}`, structured: [JSON.stringify({ '@type': 'WebPage', datePublished: '2026-11-26', dateModified: '2026-11-23' })] })
  assert.deepEqual((r => r.state === 'dated' && [r.reason.date, r.reason.proof])(checkDatedReason(lead, names, claim(), stamped, opts)), ['2026-11-26', 'page_bound'])
})

test('a page of several items is not one item\'s page: its one typed post, its stamp with that day at its top, or a "Posted" line at its top date no other item on it', () => {
  const other = 'Northfield Supply is looking for a second dispatcher to join the yard team.'
  const filler = 'Our services cover the whole region and more. '.repeat(8)
  const typedPost = [JSON.stringify({ '@type': 'BlogPosting', headline: 'Harvest fair', datePublished: '2026-12-09T09:00:00+00:00' })]
  const pageStamp = [JSON.stringify({ '@type': 'WebPage', datePublished: '2026-12-09T09:00:00+00:00' })]
  const shapes: Array<[string, Omit<ReasonPage, 'url'>, string]> = [
    ['one typed post that does not name the page', { title: 'News | Northfield Supply', published: '2026-12-09', structured: typedPost, text: `News Northfield Supply sponsors the harvest fair. Read more. ${filler}${other}` }, 'page_structured'],
    ['the page\'s stamp and the same day printed at its top', { title: 'News | Northfield Supply', published: '2026-12-09', structured: pageStamp, text: `News December 9, 2026 Northfield Supply sponsors the harvest fair. Read more. ${filler}${other}` }, 'page_bound'],
    ['a "Posted" line at its top', { title: 'News | Northfield Supply', published: null, structured: [], text: `News Posted December 9, 2026 Northfield Supply sponsors the harvest fair. Read more. ${filler}${other}` }, 'page_bound'],
  ]
  for (const [what, page, proof] of shapes) {
    // a section of the website, its front page, and an item filed under a single word: none is told apart from a page of several items
    for (const url of ['https://northfield.example/news/', 'https://northfield.example/', 'https://northfield.example/news/hiring']) {
      const v = checkDatedReason(lead, names, claim({ quote: other, url, day: '2026-12-09' }), { ...page, url }, opts)
      assert.equal(v.state, 'undated', `${what} on ${url}`)
      assert.equal(v.state === 'undated' ? v.reason.date : 'x', null)
    }
    // the same page shape at one item's own address is that item's page, and its day
    const item = 'https://northfield.example/news/a-second-dispatcher/'
    const v = checkDatedReason(lead, names, claim({ quote: other, url: item, day: null }), { ...page, url: item }, opts)
    assert.deepEqual(v.state === 'dated' && [v.reason.date, v.reason.proof], ['2026-12-09', proof], what)
  }
})

test('a site-wide publication stamp on the front page or on a listing dates no item', () => {
  const stamp = [JSON.stringify({ '@type': 'WebPage', datePublished: '2026-11-20T09:00:00+00:00' })]
  for (const url of ['https://northfield.example/', 'https://northfield.example/en/', 'https://northfield.example/category/news/']) {
    const page = ownPost('2026-11-20', { url, structured: stamp, text: `Northfield Supply November 20, 2026 welcome. ${'Our services cover the whole region and more. '.repeat(8)}${QUOTE}` })
    assert.equal(checkDatedReason(lead, names, claim({ url }), page, opts).state, 'undated', url)
  }
})

test('a page whose own markup says it is older than the window is not where a new item is dated, and is never kept as an undated item', () => {
  // seen in the lane's probe: a press piece stamped fourteen months back, its byline far from the quote
  const quote = 'Northfield Supply is proud to announce a partnership with a regional carrier.'
  const old: ReasonPage = { url: 'https://wire.example/news/northfield-partners-with-carrier-153900127.html', title: 'Northfield Supply partners with a regional carrier', published: '2025-10-02', structured: [JSON.stringify({ '@type': 'NewsArticle', headline: 'Northfield Supply partners', datePublished: '2025-10-02T15:39:00Z' })], text: `${'Markets. Latest. Watchlist. Videos. '.repeat(60)}${quote}` }
  const v = checkDatedReason(lead, names, claim({ quote, url: old.url, day: null }), old, opts)
  assert.equal(v.state, 'refused')
  assert.match(v.state === 'refused' ? v.why : '', /2025-10-02.*days ago/)
  // a section page stamped years ago that prints a new item's day beside its teaser: the item's own page is where its day is
  const teaser = 'Northfield Supply wins a utility refund for its tenants after a long review'
  const section: ReasonPage = { url: 'https://northfield.example/blog/', title: 'Blog | Northfield Supply', published: '2021-01-31', structured: [], text: `Blog December 7, 2026 ${teaser} Read more` }
  const s = checkDatedReason(lead, names, claim({ quote: teaser, url: section.url, day: '2026-12-07' }), section, opts)
  assert.equal(s.state, 'refused')
  assert.match(s.state === 'refused' ? s.why : '', /item's own page/)
  // a front page's stamp is the website's, so the day printed beside the teaser there still counts
  const front = { ...section, url: 'https://northfield.example/' }
  assert.deepEqual((r => r.state === 'dated' && [r.reason.date, r.reason.proof])(checkDatedReason(lead, names, claim({ quote: teaser, url: front.url, day: '2026-12-07' }), front, opts)), ['2026-12-07', 'page_bound'])
})

test('one item\'s own page with an untyped publication stamp is dated when its visible byline states the same day', () => {
  const url = 'https://northfield.example/notices/temporary-office-closure'
  const quote = 'The Northfield Supply trade counter will be closed to the public for the stock count.'
  const page: ReasonPage = { url, title: 'Notice of temporary closure', published: '2026-12-04', structured: [JSON.stringify({ '@type': 'WebPage', datePublished: '2026-12-04T13:01:42+00:00' })], text: `Notice of temporary closure December 4, 2026 ${quote}` }
  const v = checkDatedReason(lead, names, claim({ quote, url, day: null }), page, opts)
  assert.deepEqual(v.state === 'dated' && [v.reason.date, v.reason.proof], ['2026-12-04', 'page_bound'])
  // the stamp alone, with no byline that agrees, is a label of the page
  assert.equal(checkDatedReason(lead, names, claim({ quote, url, day: null }), { ...page, text: `Notice of temporary closure ${quote}` }, opts).state, 'undated')
})

test('a quote that names an earlier year tells an older story than the page\'s day', () => {
  const quote = 'Northfield Supply opened its first depot in 2019 and now serves three counties.'
  const page = ownPost('2026-11-20', { text: `A second warehouse ${quote}` })
  assert.equal(checkDatedReason(lead, names, claim({ quote }), page, opts).state, 'undated')
})

test('a numeric date that reads two ways states no day; one the page settles does', () => {
  const quote = 'Northfield Supply receives the regional supplier award'
  const two: ReasonPage = { url: 'https://dailyledger.example/briefs', title: 'Briefs', published: null, structured: [], text: `Briefs 08/10/2026 ${quote} for the second year running.` }
  assert.equal(checkDatedReason(lead, names, claim({ quote, url: two.url, day: '2026-10-08' }), two, opts).state, 'undated')
  const settled = { ...two, text: `Briefs 12/08/2026 ${quote} for the second year running. ${'More briefs follow below in this column. '.repeat(8)}Archive 10/28/2026` }
  const v = checkDatedReason(lead, names, claim({ quote, url: two.url, day: '2026-12-08' }), settled, opts)
  assert.deepEqual(v.state === 'dated' && [v.reason.date, v.reason.proof], ['2026-12-08', 'page_bound'])
})

test('a claim with no reason, an over-long quote or an address that is not a public web page is refused', () => {
  assert.equal(checkDatedReason(lead, names, claim({ reason: '  ' }), ownPost('2026-11-20'), opts).state, 'refused')
  assert.equal(checkDatedReason(lead, names, claim({ quote: `${QUOTE} `.repeat(6) }), ownPost('2026-11-20', { text: `${QUOTE} `.repeat(6) }), opts).state, 'refused')
  assert.equal(checkDatedReason(lead, names, claim({ url: 'ftp://northfield.example/news/a-second-warehouse/' }), ownPost('2026-11-20', { url: 'ftp://northfield.example/news/a-second-warehouse/' }), opts).state, 'refused')
  assert.equal(checkDatedReason(lead, names, claim(), ownPost('2026-11-20', { text: '' }), opts).state, 'refused')
  // a long reason is cut to one stored line, never refused for its length
  const long = checkDatedReason(lead, names, claim({ reason: 'Opened a second warehouse. '.repeat(30) }), ownPost('2026-11-20'), opts)
  assert.ok(long.state === 'dated' && long.reason.text.length <= 300)
})
