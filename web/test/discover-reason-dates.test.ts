// GetFoolish/dazl-qa#16: a lead's dated reason must be recent, and its date must be the quoted event's own.
//   reason age: one owner-settable limit (DAZL_REASON_MAX_AGE_DAYS, 365 by default) on how old a reason may be; a reason dated more
//     than a day ahead is a wrong date. Either way the reason is stale: it is not shown as a date, and it is counted by name.
//   date rivals: two or more other dates within 200 characters of the quote mean the page is a listing, and the date is not certain.
// The pure rules live in lib/discover/reason-dates.ts; the proof check (lib/discover/check.ts) applies them to text it already read.
// Stubbed pages only; companies are INVENTED. No network, no model, no key, no credits.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DATE_RIVAL_WINDOW, REASON_MAX_AGE_DAYS_DEFAULT, dateRivals, reasonAgeDays, reasonDateCounts, reasonLimitDays, reasonMaxAgeDays, reasonStale, reasonStaleNote } from '../lib/discover/reason-dates.ts'
import { checkLead, embeddedDay, isShown, relativeDay, type CheckedLead } from '../lib/discover/check.ts'
import { discoverProofHold, signalStale } from '../lib/discover/card.ts'
import { dayOf } from '../lib/discover/ats-dates.ts'
import { runDiscovery } from '../lib/discover/run.ts'
import { discoveredLead } from '../lib/scan/runner.ts'
import type { DiscoverResult, DiscoveredLead } from '../lib/discover/agent.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const NOW = new Date('2026-12-07T12:00:00Z')
const dayBefore = (days: number, from: Date = NOW) => new Date(from.getTime() - days * 86_400_000).toISOString().slice(0, 10)

// ---- reason age ----
test('age: a full date is that many whole days before today', () => {
  assert.equal(reasonAgeDays('opened a second office on 14 October 2026', NOW), 54)
  assert.equal(reasonAgeDays('2026-12-07', NOW), 0)
  assert.equal(reasonAgeDays('December 6, 2026', NOW), 1)
  assert.equal(reasonAgeDays('no date here', NOW), null)
  assert.equal(reasonAgeDays(null, NOW), null)
})

test('age: a month-only date is the last day of that month, or today while that month is still running', () => {
  assert.equal(reasonAgeDays('October 2026', NOW), 37)          // 31 October 2026
  assert.equal(reasonAgeDays('in February 2026', NOW), 282)     // 28 February 2026
  assert.equal(reasonAgeDays('December 2026', NOW), 0)          // the month is running: today
  assert.equal(reasonAgeDays('Dec. 2026', NOW), 0)
})

test('age: with several dates the earliest is the event date', () => {
  assert.equal(reasonAgeDays('announced 14 October 2026, reported 2 November 2026 and again on 2026-11-20', NOW), 54)
  assert.equal(reasonAgeDays('November 2026 update on the March 3, 2026 opening', NOW), 279)
})

test('stale: over the limit is stale, at the limit is not', () => {
  const max = REASON_MAX_AGE_DAYS_DEFAULT
  assert.equal(max, 365)
  assert.equal(reasonStale(reasonAgeDays(dayBefore(max), NOW), max), false)
  assert.equal(reasonStale(reasonAgeDays(dayBefore(max + 1), NOW), max), true)
  assert.equal(reasonStale(null, max), false, 'no date is not a stale date')
})

test('stale: tomorrow is allowed, two days ahead is a wrong date', () => {
  assert.equal(reasonAgeDays(dayBefore(-1), NOW), -1)
  assert.equal(reasonStale(reasonAgeDays(dayBefore(-1), NOW), 365), false)
  assert.equal(reasonStale(reasonAgeDays(dayBefore(-2), NOW), 365), true)
})

test('the setting changes the limit; anything that is not a positive whole number leaves the default', () => {
  assert.equal(reasonMaxAgeDays({}), 365)
  assert.equal(reasonMaxAgeDays({ DAZL_REASON_MAX_AGE_DAYS: '90' }), 90)
  assert.equal(reasonMaxAgeDays({ DAZL_REASON_MAX_AGE_DAYS: ' 730 ' }), 730)
  for (const bad of ['', '0', '-5', 'abc', '12.5']) assert.equal(reasonMaxAgeDays({ DAZL_REASON_MAX_AGE_DAYS: bad }), 365, bad)
  const age = reasonAgeDays(dayBefore(100), NOW)
  assert.equal(reasonStale(age, reasonMaxAgeDays({ DAZL_REASON_MAX_AGE_DAYS: '90' })), true)
  assert.equal(reasonStale(age, reasonMaxAgeDays({})), false)
})

// ---- date rivals ----
const QUOTE = 'Larkmoor Dental said it is opening a second clinic.'
const OWN = '2026-10-14'
const pad = (n: number) => 'x'.repeat(n)

test('rivals: no other date near the quote is no conflict', () => {
  const r = dateRivals(`On 14 October 2026 ${QUOTE} More to follow.`, QUOTE, OWN)
  assert.deepEqual(r, { found: true, rivals: [], conflict: false })
})

test('rivals: one other date near the quote is not a conflict', () => {
  const r = dateRivals(`Published 15 October 2026. On 14 October 2026 ${QUOTE}`, QUOTE, OWN)
  assert.deepEqual(r, { found: true, rivals: ['2026-10-15'], conflict: false })
})

test('rivals: two other dates near the quote are a conflict (a listing)', () => {
  const page = `3 November 2026\nBrindle Works wins an award.\n14 October 2026\n${QUOTE}\n28 September 2026\nOsprey Freight names a finance chief.`
  const r = dateRivals(page, QUOTE, OWN)
  assert.equal(r.conflict, true)
  assert.deepEqual([...r.rivals].sort(), ['2026-09-28', '2026-11-03'])
})

test('rivals: a month-only date counts as a date, unless it is the month of the lead\'s own date', () => {
  assert.deepEqual(dateRivals(`October 2026 news. On 14 October 2026 ${QUOTE} Archive: September 2026.`, QUOTE, OWN).rivals, ['2026-09'])
  assert.equal(dateRivals(`Archive: August 2026, September 2026. On 14 October 2026 ${QUOTE}`, QUOTE, OWN).conflict, true)
})

test('rivals: dates more than 200 characters from the quote are ignored', () => {
  assert.equal(DATE_RIVAL_WINDOW, 200)
  const far = `3 November 2026 ${pad(210)} On 14 October 2026 ${QUOTE} ${pad(210)} 28 September 2026 and 1 August 2026`
  assert.deepEqual(dateRivals(far, QUOTE, OWN), { found: true, rivals: [], conflict: false })
  const near = `3 November 2026 ${pad(150)} On 14 October 2026 ${QUOTE} ${pad(150)} 28 September 2026`
  assert.equal(dateRivals(near, QUOTE, OWN).conflict, true)
})

test('rivals: the lead\'s own date repeated, in any written form, is not a rival', () => {
  const page = `2026-10-14 | October 14, 2026 | 14 Oct 2026. On 14 October 2026 ${QUOTE} Posted 15 October 2026.`
  assert.deepEqual(dateRivals(page, QUOTE, OWN), { found: true, rivals: ['2026-10-15'], conflict: false })
})

test('rivals: whole tokens only - a year inside a longer number is not a date', () => {
  const page = `Ref 3 November 20261 and order 12026-09-28 and 2026-09-281. On 14 October 2026 ${QUOTE} Tel 28092026.`
  assert.deepEqual(dateRivals(page, QUOTE, OWN), { found: true, rivals: [], conflict: false })
})

test('rivals: a quote that is not on the page says nothing about its date', () => {
  assert.deepEqual(dateRivals('3 November 2026 and 28 September 2026 and nothing else.', QUOTE, OWN), { found: false, rivals: [], conflict: false })
})

// ---- end to end through the proof check, on a stub page ----
const lead = (o: Partial<DiscoveredLead> = {}): DiscoveredLead => ({ company: 'Larkmoor Dental', domain: null, signal: 'opening a second clinic', signal_date: OWN,
  evidence_url: 'https://news.example/larkmoor-dental', evidence_quote: QUOTE, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: 'fits', ...o })
const noNetwork: typeof fetch = async () => new Response('', { status: 404 })
const check = (l: DiscoveredLead, text: string, now: Date = NOW) => checkLead(l, [{ url: l.evidence_url, title: l.company, page_age: null, text }], noNetwork, 12_000, now)

test('proof check: a fresh page with one date keeps the lead dated as before, and says how old the reason is', async () => {
  const c = await check(lead(), `On 14 October 2026 ${QUOTE}`)
  assert.equal(isShown(c), true)
  assert.deepEqual([c.date, c.date_source, c.date_on_page], [OWN, 'page', true])
  assert.equal(c.reason_age_days, 54)
  assert.equal(c.reason_stale, undefined)
  assert.equal(c.date_certain, undefined)
  const stored = discoveredLead(c, 0)
  assert.deepEqual([stored.event_date, stored.date_status, stored.event_date_proof, stored.timing_note], [OWN, 'verified', 'page_bound', null])
})

test('proof check: a 400-day-old reason is not presented as timely, and is named and counted as reason_stale', async () => {
  const old = dayBefore(400)   // 2025-11-02
  const c = await check(lead({ signal_date: old }), `On ${old} ${QUOTE}`)
  assert.equal(isShown(c), true, 'the lead is still shown: only its date is no longer a reason')
  assert.deepEqual([c.date, c.date_source, c.date_on_page], [null, null, false])
  assert.deepEqual([c.reason_stale, c.reason_age_days, c.reason_date], [true, 400, old])
  const stored = discoveredLead(c, 0)
  assert.deepEqual([stored.event_date, stored.date_status, stored.event_date_proof, stored.intent], [null, 'undated', null, 3])
  assert.equal(stored.timing_note, reasonStaleNote(old, 400, 365))
  assert.match(stored.timing_note ?? '', /^reason_stale: /)
  assert.deepEqual(reasonDateCounts([c], 365), { max_age_days: 365, stale: 1, date_uncertain: 0 })
})

test('proof check: the setting in force decides - 90 days makes a 100-day-old reason stale', async () => {
  const day = dayBefore(100)
  const before = process.env.DAZL_REASON_MAX_AGE_DAYS
  try {
    process.env.DAZL_REASON_MAX_AGE_DAYS = '90'
    const tight = await check(lead({ signal_date: day }), `On ${day} ${QUOTE}`)
    assert.deepEqual([tight.date, tight.reason_stale, tight.reason_age_days], [null, true, 100])
    delete process.env.DAZL_REASON_MAX_AGE_DAYS
    const usual = await check(lead({ signal_date: day }), `On ${day} ${QUOTE}`)
    assert.deepEqual([usual.date, usual.reason_stale, usual.reason_age_days], [day, undefined, 100])
  } finally {
    if (before === undefined) delete process.env.DAZL_REASON_MAX_AGE_DAYS
    else process.env.DAZL_REASON_MAX_AGE_DAYS = before
  }
})

test('proof check: a reason dated two days ahead is a wrong date and is stale', async () => {
  const ahead = dayBefore(-2)
  const c = await check(lead({ signal_date: ahead }), `On ${ahead} ${QUOTE}`)
  assert.deepEqual([c.date, c.reason_stale, c.reason_age_days], [null, true, -2])
  assert.match(discoveredLead(c, 0).timing_note ?? '', /^reason_stale: .*future/)
})

test('proof check: a listing page marks the date uncertain, and the date is not called confirmed', async () => {
  let fetched = 0
  const counting: typeof fetch = async () => { fetched++; return new Response('', { status: 404 }) }
  const page = `Latest news\nPosted 3 November 2026\nBrindle Works wins an award.\nOn 14 October 2026 ${QUOTE}\nPosted 28 September 2026\nOsprey Freight names a finance chief.`
  const l = lead()
  const c = await checkLead(l, [{ url: l.evidence_url, title: l.company, page_age: null, text: page }], counting, 12_000, NOW)
  assert.equal(isShown(c), true)
  assert.equal(c.date_certain, false)
  assert.deepEqual([c.date, c.date_source, c.date_on_page], [OWN, 'page', false])
  assert.equal(fetched, 0, 'decided on the text already read: no new read of the page')
  const stored = discoveredLead(c, 0)
  assert.deepEqual([stored.event_date, stored.date_status, stored.event_date_proof], [OWN, 'unverified', null])
  assert.match(stored.event_date_proof_note ?? '', /^date_uncertain: /)
  assert.deepEqual(reasonDateCounts([c], 365), { max_age_days: 365, stale: 0, date_uncertain: 1 })
  // the same sentence on a page with no other dates is confirmed, so the listing is what made the difference
  const alone = await check(lead(), `Latest news\nBrindle Works wins an award.\nOn 14 October 2026 ${QUOTE}\nOsprey Freight names a finance chief.`)
  assert.deepEqual([alone.date_on_page, alone.date_certain], [true, undefined])
})

test('proof check: a lead with no date behaves exactly as before', async () => {
  const c = await check(lead({ signal_date: null }), QUOTE)
  assert.equal(isShown(c), true)
  assert.deepEqual([c.date, c.date_source, c.date_on_page], [null, null, false])
  for (const k of ['reason_age_days', 'reason_stale', 'reason_date', 'date_certain'] as const) assert.equal(k in c, false, k)
  const stored = discoveredLead(c, 0)
  assert.deepEqual([stored.event_date, stored.date_status, stored.event_date_proof, stored.event_date_proof_note, stored.timing_note], [null, 'undated', null, null, null])
})

test('a whole run: the stale reason comes back undated and named, the fresh one dated', async () => {
  const today = new Date()
  const fresh = lead({ company: 'Brindle Works', evidence_url: 'https://news.example/brindle-works', evidence_quote: 'Brindle Works said it is opening a second clinic.', signal_date: dayBefore(30, today) })
  const stale = lead({ signal_date: dayBefore(400, today) })
  const leads = [fresh, stale]
  const result: DiscoverResult = { leads, seen: leads.map(l => ({ url: l.evidence_url, title: l.company, page_age: null, text: `On ${l.signal_date} ${l.evidence_quote}` })),
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 5, requests: 1, usd: 0.3 }, stop: 'end_turn', model: 'm', note: null } as DiscoverResult
  const run = await runDiscovery({ query: 'q' }, { maxUsd: 1, wantShown: 1 }, { apiKey: 'k', fetch: noNetwork, discover: async () => result, enrich: null, judge: null })
  const by = (company: string) => run.leads.find(l => l.company === company) as CheckedLead
  assert.deepEqual([by('Brindle Works').date, by('Brindle Works').reason_age_days, by('Brindle Works').reason_stale], [fresh.signal_date, 30, undefined])
  assert.deepEqual([by('Larkmoor Dental').date, by('Larkmoor Dental').reason_age_days, by('Larkmoor Dental').reason_stale], [null, 400, true])
  assert.deepEqual(reasonDateCounts(run.leads, reasonMaxAgeDays(process.env)), { max_age_days: 365, stale: 1, date_uncertain: 0 })
})

// ---- one limit, everywhere a reason's age is judged or displayed ----
async function withLimit<T>(value: string | undefined, run: () => T | Promise<T>): Promise<T> {
  const before = process.env.DAZL_REASON_MAX_AGE_DAYS
  if (value === undefined) delete process.env.DAZL_REASON_MAX_AGE_DAYS
  else process.env.DAZL_REASON_MAX_AGE_DAYS = value
  try { return await run() } finally {
    if (before === undefined) delete process.env.DAZL_REASON_MAX_AGE_DAYS
    else process.env.DAZL_REASON_MAX_AGE_DAYS = before
  }
}
// Every place that judges the age of a date `days` old: is it refused (too old) there?
async function refusedEverywhere(days: number): Promise<Record<string, boolean>> {
  const day = dayBefore(days)
  const printed = await check(lead({ signal_date: day }), `On ${day} ${QUOTE}`)
  const l = lead({ signal_date: null })
  const indexed = await checkLead(l, [{ url: l.evidence_url, title: l.company, page_age: day, text: QUOTE }], noNetwork, 12_000, NOW)
  const stored = { event_date: day, event_date_proof: 'page_bound', signal: 'opening a second clinic' }
  return {
    'the proof check, a printed day': printed.date === null && printed.reason_stale === true,
    'the proof check, the search index day': indexed.date === null,
    'a typed datePublished': embeddedDay(`<script type="application/ld+json">{"@type":"Article","datePublished":"${day}"}</script>`, NOW) === null,
    'a "posted N days ago" label': relativeDay(`Posted ${days} days ago`, NOW) === null,
    'a job board record': dayOf(day, NOW) === null,
    'the card rule': signalStale(day, NOW),
    'the card hold': /It stays here as background/.test(discoverProofHold(stored as never, NOW) ?? ''),
    'the stored note': /^reason_stale: /.test(discoveredLead(printed, 0).timing_note ?? ''),
  }
}
const all = (o: Record<string, boolean>, want: boolean) => assert.deepEqual(o, Object.fromEntries(Object.keys(o).map(k => [k, want])))

test('one limit: set to 30, a 40-day-old reason is stale everywhere it is judged or displayed', async () => {
  all(await withLimit(undefined, () => refusedEverywhere(40)), false)
  all(await withLimit('30', () => refusedEverywhere(40)), true)
  await withLimit('30', () => {
    assert.equal(reasonLimitDays(), 30)
    assert.match(discoverProofHold({ event_date: dayBefore(40), event_date_proof: 'page_bound', signal: 'opening a second clinic' } as never, NOW) ?? '', /^The signal is more than 30 days old\./)
  })
})

test('one limit: set to 730, a 400-day-old reason is accepted everywhere', async () => {
  all(await withLimit(undefined, () => refusedEverywhere(400)), true)
  all(await withLimit('730', () => refusedEverywhere(400)), false)
  await withLimit('730', async () => {
    const day = dayBefore(400)
    const c = await check(lead({ signal_date: day }), `On ${day} ${QUOTE}`)
    assert.deepEqual([c.date, c.date_on_page, c.reason_age_days, c.reason_stale], [day, true, 400, undefined])
    assert.deepEqual([discoveredLead(c, 0).date_status, discoveredLead(c, 0).event_date_proof], ['verified', 'page_bound'])
    assert.deepEqual(reasonDateCounts([c], reasonLimitDays()), { max_age_days: 730, stale: 0, date_uncertain: 0 })
  })
})

test('one limit: in the browser the lead carries it, and the default wording is unchanged', async () => {
  // fit: 4 - a graded fit, which the card's hold also asks for since 4fb339bc; the date is what this test varies
  const stored = (days: number, carried?: number) => ({ event_date: dayBefore(days), event_date_proof: 'page_bound', signal: 'opening a second clinic', fit: 4, ...(carried ? { reason_max_age_days: carried } : {}) }) as never
  await withLimit(undefined, () => {   // no server setting to read, as in the browser
    assert.equal(reasonLimitDays(30), 30)
    assert.match(discoverProofHold(stored(40, 30), NOW) ?? '', /^The signal is more than 30 days old\./)
    assert.equal(discoverProofHold(stored(400, 730), NOW), null)
    assert.equal(discoverProofHold(stored(40), NOW), null)
    assert.match(discoverProofHold(stored(400), NOW) ?? '', /^The signal is more than a year old\./)
    for (const bad of [0, -3, 1.5, Number.NaN]) assert.equal(reasonLimitDays(bad), 365)
  })
})

// ---- review of the branch (GetFoolish/dazl-qa#16): the page's typed markup on a listing, and what the card says of a dropped date ----
const htmlFetch = (html: string): typeof fetch => async () => new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
const ld = (nodes: unknown) => `<script type="application/ld+json">${JSON.stringify(nodes)}</script>`

test('proof check: on a listing dazl read itself, another item\'s typed datePublished never confirms or replaces the uncertain date', async () => {
  const l = lead({ evidence_url: 'https://news.example/news' })
  const html = `<html><head>${ld([
    { '@type': 'BlogPosting', headline: 'Brindle Works wins an award', datePublished: '2026-11-03', url: 'https://news.example/news/brindle-works' },
    { '@type': 'BlogPosting', headline: 'Larkmoor Dental', datePublished: '2026-10-14', url: 'https://news.example/news/larkmoor-dental' },
    { '@type': 'BlogPosting', headline: 'Osprey Freight', datePublished: '2026-09-28', url: 'https://news.example/news/osprey-freight' },
  ])}</head><body><h1>Latest news</h1><p>Posted 3 November 2026</p><p>Brindle Works wins an award.</p><p>On 14 October 2026 ${QUOTE}</p><p>Posted 28 September 2026</p><p>Osprey Freight names a finance chief.</p></body></html>`
  const c = await checkLead(l, [], htmlFetch(html), 12_000, NOW)
  assert.equal(isShown(c), true)
  assert.deepEqual([c.date, c.date_source, c.date_on_page, c.date_certain], [OWN, 'page', false, false], 'the first item\'s day (3 November) is not this lead\'s')
  assert.deepEqual([discoveredLead(c, 0).date_status, discoveredLead(c, 0).event_date_proof], ['unverified', null])
})

test('proof check: an uncertain date is confirmed by typed markup that names this very page', async () => {
  const l = lead()
  const html = `<html><head>${ld({ '@type': 'NewsArticle', headline: 'Larkmoor Dental', datePublished: '2026-10-14', url: l.evidence_url })}</head><body><p>Published 15 October 2026. Updated 16 October 2026.</p><p>On 14 October 2026 ${QUOTE}</p></body></html>`
  const c = await checkLead(l, [], htmlFetch(html), 12_000, NOW)
  assert.deepEqual([c.date, c.date_on_page, c.date_on_page_field, c.date_certain], [OWN, true, 'NewsArticle.datePublished', undefined])
})

test('card: a date dropped as too old or as a future date is said on the card, not called a missing date', async () => {
  const old = dayBefore(400), ahead = dayBefore(-2)
  const row = async (day: string) => { const s = discoveredLead(await check(lead({ signal_date: day }), `On ${day} ${QUOTE}`), 0); return { event_date: s.event_date, event_date_proof: s.event_date_proof, timing_note: s.timing_note, signal: s.signal } as never }
  assert.equal(discoverProofHold(await row(old), NOW), `The signal is dated ${old}, which is older than the limit. It stays here as background; it is not a reason to write now.`)
  assert.equal(discoverProofHold(await row(ahead), NOW), `The signal is dated ${ahead}, which is in the future, so the date is not trusted. Open the proof to check it.`)
  assert.match(discoverProofHold({ event_date: null, timing_note: null, signal: 'opening a second clinic' } as never, NOW) ?? '', /^The signal has no date/)
})
