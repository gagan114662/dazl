// The dated reason to write to a buyer now: a public item about that organisation, the page that shows it, and the item's
// day. The agent proposes one; this file decides what of it is kept. Pure: no reads, no model, no clock of its own.
//
// dayOfQuoteOnPage is the one narrow question, "what day does this fetched page itself establish for this quote?", answered
// only with the date rules the product already has (lib/scan/date-in-text.ts, event-date-binding.ts, own-post-date.ts,
// page-timing.ts, lib/discover/check.ts structuredDay, lib/discover/reason-dates.ts), in this order:
//   1. the page's own typed markup: the article node that names this page or agrees with the page's one publication day; a
//      job posting's own day when it is this page's posting. Only on one item's own page, never a front page or a listing;
//   2. the page's one publication stamp together with a visible byline that states the same day;
//   3. a "Posted" / "Published" line printed at the top or by the quote;
//   4. a day printed beside the quote. On the organisation's own website: unless two or more other dates stand there too.
//      On anyone else's page: only a day the page's own statement ties to this organisation.
// An update, review or copyright stamp is never the item's day. A piece whose markup carries an earlier stamp older than
// the window was republished or backdated and keeps no day. A day the page does not establish is no day: never the model's.
//
// checkReason wraps it into the verdict on a proposed reason: refused (not on the page, not about this organisation, older
// than the window), kept without a date (the page establishes none), or dated.
//
// Joining with the dated-reason lane: its lib/search/dated-reason.ts checkDatedReason has this same signature and returns
// this same shape, built on functions that lane adds to the shared date modules. Once both are on one branch, checkReason
// here becomes a re-export of checkDatedReason and dayOfQuoteOnPage is deleted; nothing that calls them changes.
import { companyOnPage, datesThisPosting, quoteStatements, structuredDay } from '../../discover/check.ts'
import { DATE_RIVAL_WINDOW, DATE_UNCERTAIN_NOTE, dateRivals, reasonAgeDays } from '../../discover/reason-dates.ts'
import { dateMentions, eventYears } from '../../scan/date-in-text.ts'
import { eventDateBound } from '../../scan/event-date-binding.ts'
import { earlierStamp, statesDay } from '../../scan/own-post-date.ts'
import { NOT_EVENT, resolveTiming } from '../../scan/page-timing.ts'
import { sameWebsite } from '../buyer-candidate-filter.ts'

export const REASON_TEXT_MAX = 300, REASON_QUOTE_MAX = 400, REASON_URL_MAX = 500
/** What is stored: the reason in words, the page's own words, the page, the item's day and what established it (null: no day). */
export interface DatedReason { text: string; quote: string; source_url: string; date: string | null; proof: 'page_bound' | 'page_structured' | null; note: string | null }
export interface ReasonClaim { reason: string; quote: string; url: string; day: string | null }
export interface ReasonPage { url: string; title: string | null; text: string | null; published?: string | null; structured?: string[] }
export type ReasonVerdict =
  | { state: 'dated'; reason: DatedReason }
  | { state: 'undated'; reason: DatedReason; why: string }
  | { state: 'refused'; why: string }
export type EstablishedDay = { day: string; proof: 'page_bound' | 'page_structured'; note: string } | { day: null; why: string; stale?: true }

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/
const BYLINE_CHARS = 1500
// A website's front page, or a page that lists many items: its markup and its stamps are the website's, not one item's.
const LISTING = /\/(?:tags?|categor(?:y|ies)|authors?|archives?|search|page|feed|topics?)(?:\/|$)/i
function frontOrListing(url: string): boolean {
  const address = URL.parse(url)
  return !address || address.pathname.replace(/\/+$/, '') === '' || LISTING.test(address.pathname)
}
const plain = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
const wordsOf = (s: string) => plain(s).match(/[\p{L}\p{N}]+/gu) ?? []
// The calendar days the page prints beside the quote, for each place the quote stands (its words in order, whatever the
// punctuation between them): every full date that reads one way and stands wholly within DATE_RIVAL_WINDOW characters either
// side of it, with the few characters before it.
function daysBeside(page: string, quote: string): Array<Array<{ day: string; before: string }>> {
  const fragments = quote.split(/…|\.{3}/).map(wordsOf).filter(w => w.length > 0)
  if (fragments.flat().join(' ').length < 12) return []
  const text = plain(page)
  const place = new RegExp(fragments.map(w => w.join('[^\\p{L}\\p{N}]+')).join('[\\s\\S]{0,400}?'), 'gu')
  const dates = dateMentions(text).filter(m => m.day !== null)
  return [...text.matchAll(place)].map(m => {
    const from = m.index - DATE_RIVAL_WINDOW, to = m.index + m[0].length + DATE_RIVAL_WINDOW
    return dates.filter(d => d.index >= from && d.end <= to).map(d => ({ day: d.day!, before: text.slice(Math.max(0, d.index - 40), d.index) }))
  })
}
// One stored line: whitespace flattened, cut at the last sentence end inside the limit when there is one.
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= REASON_TEXT_MAX) return flat
  const head = flat.slice(0, REASON_TEXT_MAX), end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '))
  return end >= 60 ? head.slice(0, end + 1) : head
}

/** The day this fetched page itself establishes for the quote, or why it establishes none. `claimed` is the day the agent named
 *  (a hint for which printed day to look at, never a day by itself); `own`: the page is on the organisation's own website;
 *  `names`: the names the organisation goes by. */
export function dayOfQuoteOnPage(page: { url: string; text: string; published?: string | null; structured?: string[] }, quote: string, claimed: string | null, own: boolean, names: readonly string[], opts: { now: Date; windowDays: number }): EstablishedDay {
  const { now, windowDays } = opts
  const address = URL.parse(page.url), blocks = page.structured ?? [], text = page.text.replace(/\s+/g, ' ')
  const published = page.published && ISO_DAY.test(page.published) ? page.published : null
  const olderThanWindow = (stamp: string | null): boolean => { if (!stamp) return false; const age = reasonAgeDays(stamp.slice(-10), now); return age === null || age > windowDays }
  let held: string | null = null
  if (!frontOrListing(page.url)) {
    // The existing reader of typed markup takes a page's source: the blocks the fetcher kept are handed to it as that.
    const markup = blocks.map(block => `<script type="application/ld+json">${block}</script>`).join('\n')
    const article = markup ? structuredDay(markup, now, false, address) : null
    if (article && (article.names_page || published === article.day)) {
      const earlier = earlierStamp(blocks, article.day)
      if (!olderThanWindow(earlier)) return { day: article.day, proof: 'page_structured', note: `the page's own typed ${article.field} states the day` }
      held = `the page's own markup carries an earlier ${earlier}, so the piece was republished or backdated`
    }
    const posting = markup ? structuredDay(markup, now, true, address) : null
    if (posting && datesThisPosting(posting, text, address)) return { day: posting.day, proof: 'page_structured', note: `the page's own typed ${posting.field} states the day` }
    const at = text.toLowerCase().indexOf(quote.replace(/\s+/g, ' ').toLowerCase().slice(0, 60))
    const byline = published !== null && (statesDay(text.slice(0, BYLINE_CHARS), published) || (at >= 0 && statesDay(text.slice(Math.max(0, at - 300), at + 300), published)))
    if (byline && published !== null) {
      const earlier = earlierStamp(blocks, published)
      if (!olderThanWindow(earlier)) return { day: published, proof: 'page_bound', note: 'the page\'s publication stamp and its visible byline state the same day' }
      held = `the page's own markup carries an earlier ${earlier}, so the piece was republished or backdated`
    }
    // A publication stamp no byline agrees with never dates an item, but it does say how old the page is: a page stamped older
    // than the window is not where a new item is dated.
    const stamped = held === null && published !== null ? reasonAgeDays(published, now) : null
    if (stamped !== null && stamped > windowDays) return { day: null, stale: true, why: `the page's own markup is stamped ${published}, ${stamped} days ago, which is older than the last ${windowDays} days; when the page lists several items, open the item's own page` }
  }
  if (held) return { day: null, why: held }
  const cued = resolveTiming(text, quote, null, now.getUTCFullYear()).published
  if (cued) return { day: cued, proof: 'page_bound', note: 'a "Posted" or "Published" line on the page states the day' }
  // Beside the quote: the day the agent named when the page prints it there, else the only day printed there. A day after an
  // edit or copyright label is the page's own, and a day still to come is something the item announces, not the item's day.
  const today = now.toISOString().slice(0, 10)
  const places = daysBeside(text, quote).map(place => [...new Set(place.filter(d => !NOT_EVENT.test(d.before.slice(-30)) && d.day <= today).map(d => d.day))])
  const none = claimed ? `the page does not print ${claimed} by the quote and its own markup does not declare it` : 'the page prints no day by the quote and declares none in its own markup'
  if (!own) {
    // Someone else's page speaks of many organisations: the day beside the quote may be a neighbour's. It counts only when the
    // page's own statement ties it to this organisation.
    const stated = [...new Set([...(claimed && claimed <= today ? [claimed] : []), ...places.flat()])].filter(day => names.some(name => eventDateBound(day, text, quote, name).bound))
    const tied = claimed && stated.includes(claimed) ? claimed : stated.length === 1 ? stated[0] : null
    return tied ? { day: tied, proof: 'page_bound', note: 'the page states the day in its statement about this organisation' }
      : { day: null, why: stated.length > 1 ? `the page states more than one day for this organisation by the quote (${stated.join(', ')}); name the item's own day` : places.flat().length ? 'the page prints a day by the quote, but not in a statement about this organisation' : none }
  }
  const beside = claimed && places.some(days => days.includes(claimed)) ? claimed : places.find(days => days.length === 1)?.[0] ?? null
  if (!beside) return { day: null, why: none }
  if (dateRivals(text, quote, beside).conflict) return { day: null, why: DATE_UNCERTAIN_NOTE }
  return { day: beside, proof: 'page_bound', note: 'the date is printed on the page beside the quote' }
}

/** What of a proposed reason is kept. `page` is the fetched page the claim cites; `names` the names the organisation goes by. */
export function checkReason(lead: { company: string; domain: string | null }, names: readonly string[], claim: ReasonClaim, page: ReasonPage, opts: { now: Date; windowDays: number }): ReasonVerdict {
  const refused = (why: string): ReasonVerdict => ({ state: 'refused', why })
  const text = oneLine(claim.reason), quote = claim.quote.replace(/\s+/g, ' ').trim()
  if (!text) return refused('no reason was given in words')
  const address = URL.parse(claim.url)
  if (!address || !/^https?:$/.test(address.protocol) || address.username || address.password || claim.url.length > REASON_URL_MAX || claim.url !== page.url) return refused('the source must be the exact address of a public web page that was read')
  if (!page.text) return refused('the source page was not read')
  if (quote.length > REASON_QUOTE_MAX) return refused(`the quote is longer than ${REASON_QUOTE_MAX} characters: copy one sentence or heading`)
  const said = quoteStatements(quote, page.text)
  if (!said.length) return refused('the quote is not on the page as written: copy one sentence or heading of it, character for character')
  const own = !!lead.domain && sameWebsite(address.hostname, lead.domain)
  const everyName = [...new Set([lead.company, ...names])]
  if (!own && !everyName.some(name => said.some(statement => companyOnPage(name, statement)) || (!!page.title && companyOnPage(name, page.title))))
    return refused('the page is not on the organisation\'s own website, and neither the statement that holds the quote nor the page\'s title names this organisation')
  const kept = (date: string | null, proof: DatedReason['proof'], note: string | null): DatedReason => ({ text, quote, source_url: page.url, date, proof, note })
  const claimed = claim.day && ISO_DAY.test(claim.day) ? claim.day : null
  const found = dayOfQuoteOnPage({ ...page, text: page.text }, quote, claimed, own, everyName, opts)
  if (found.day === null) return found.stale ? refused(found.why) : { state: 'undated', reason: kept(null, null, null), why: found.why }
  const older = eventYears(quote).filter(year => year <= Number(found.day.slice(0, 4)) - 2)
  if (older.length) return { state: 'undated', reason: kept(null, null, null), why: `the quote itself names ${Math.min(...older)}, an earlier year than the page's day ${found.day}` }
  const age = reasonAgeDays(found.day, opts.now)
  if (age === null || age < 0) return { state: 'undated', reason: kept(null, null, null), why: `the page dates the item ${found.day}, which is in the future` }
  if (age > opts.windowDays) return refused(`the item is dated ${found.day}, ${age} days ago; only an item from the last ${opts.windowDays} days is a reason to write now`)
  return { state: 'dated', reason: kept(found.day, found.proof, found.note) }
}
