// The dated reason to contact a buyer now: the most recent public item about that organisation (something it announced, posted,
// published, advertised or was reported doing), with the page that shows it and the item's day. The research agent proposes one; this
// decides what of it is kept. Pure: no reads, no model, no clock of its own. Nothing here is taken on the model's word.
//   kept at all   the quote stands on the page that was fetched, and the page is about this organisation: a page of its own website,
//                 or a page elsewhere whose statement holding the quote, or whose title, names it.
//   dated         the day comes from that same page, by the date rules the product already has, in this order:
//                   1. the page's own typed markup: the article node that names this page (lib/discover/check.ts structuredDayIn),
//                      or, at one item's own address, the article node whose day is the page's only publication day; a job
//                      posting's own datePosted (datesThisPosting);
//                   2. at one item's own address, the page's publication stamp together with a visible byline that states the
//                      same day (lib/scan/own-post-date.ts);
//                   3. at one item's own address, a "Posted / Published" line printed at the top or by the quote
//                      (lib/scan/page-timing.ts resolveTiming);
//                   4. a day printed beside the quote. On the organisation's own website: unless two or more other dates stand
//                      there too (lib/discover/reason-dates.ts). On anyone else's page, where a neighbouring sentence may be
//                      about another organisation: only a day the page's own statement ties to this organisation
//                      (lib/scan/event-date-binding.ts eventDateBound).
//                 One item's own address is the existing rule (own-post-date.ts isArticleAddress): a slug of three words or
//                 more that is not a listing. Anywhere else the page may hold several items (a front page, a section, a list),
//                 so a day that speaks for the whole page - its stamp, its top line, its one typed post - dates no item on it:
//                 there only a node that names the page, or a day beside the quote, counts. Markup never counts on a front
//                 page or a listing. An update, review or copyright stamp is never the item's day, and a quote that names an
//                 earlier year keeps none. A piece whose markup carries a stamp earlier than its publication day is dated by
//                 that day when the earlier stamp is inside the window too (a post written ahead and scheduled); when that
//                 stamp is older than the window the piece was republished or backdated, and it keeps no day.
//   in the window not in the future, and not older than the window the caller passes (reason-dates.ts datedReasonWindowDays).
// An item whose day the page does not establish is kept without a date. An item older than the window is refused: it is history,
// and saying so lets the research look for a newer one. So is an item on a page whose own publication stamp is older than the window.
import { companyOnPage, datesThisPosting, quoteStatements, structuredDayIn, type DatedReason } from '../discover/check.ts'
import { DATE_UNCERTAIN_NOTE, dateRivals, daysBesideQuote, reasonAgeDays } from '../discover/reason-dates.ts'
import { eventYears } from '../scan/date-in-text.ts'
import { eventDateBound } from '../scan/event-date-binding.ts'
import { BYLINE_CHARS, earliestStamp, isArticleAddress, isFrontOrListingAddress, statesDay } from '../scan/own-post-date.ts'
import { NOT_EVENT, resolveTiming } from '../scan/page-timing.ts'
import { sameWebsite } from './buyer-candidate-filter.ts'

export const REASON_TEXT_MAX = 300, REASON_QUOTE_MAX = 400, REASON_URL_MAX = 500
export interface ReasonClaim { reason: string; quote: string; url: string; day: string | null }
export interface ReasonPage { url: string; title: string | null; text: string | null; published?: string | null; structured?: string[] }
export type ReasonVerdict =
  | { state: 'dated'; reason: DatedReason }
  | { state: 'undated'; reason: DatedReason; why: string }
  | { state: 'refused'; why: string }

type Established = { day: string; proof: 'page_bound' | 'page_structured'; note: string } | { day: null; why: string; stale?: true }
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

// One stored line: whitespace flattened, cut at the last sentence end inside the limit when there is one.
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= REASON_TEXT_MAX) return flat
  const head = flat.slice(0, REASON_TEXT_MAX), end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '))
  return end >= 60 ? head.slice(0, end + 1) : head
}

function establishedDay(page: { url: string; text: string; published?: string | null; structured?: string[] }, quote: string, claimed: string | null, now: Date, windowDays: number, own: boolean, names: readonly string[]): Established {
  const address = URL.parse(page.url), blocks = page.structured ?? [], text = page.text.replace(/\s+/g, ' ')
  const published = page.published && ISO_DAY.test(page.published) ? page.published : null
  // stamp: "dateModified 2026-11-23", a stamp of the piece that is earlier than its publication day
  const olderThanWindow = (stamp: string | null | undefined): boolean => { if (!stamp) return false; const age = reasonAgeDays(stamp.slice(-10), now); return age === null || age > windowDays }
  // One item's own page by its address. Anywhere else a day that speaks for the whole page may be another item's.
  const single = isArticleAddress(page.url)
  let held: string | null = null
  if (!isFrontOrListingAddress(page.url)) {
    const article = structuredDayIn(blocks, now, false, address)
    if (article && (article.names_page || (single && published === article.day))) {
      if (!olderThanWindow(article.earlier)) return { day: article.day, proof: 'page_structured', note: `the page's own typed ${article.field} states the day` }
      held = `the page's own markup carries an earlier ${article.earlier}, so the piece was republished or backdated`
    }
    const posting = structuredDayIn(blocks, now, true, address)
    if (posting && datesThisPosting(posting, text, address)) return { day: posting.day, proof: 'page_structured', note: `the page's own typed ${posting.field} states the day` }
    const at = text.toLowerCase().indexOf(quote.replace(/\s+/g, ' ').toLowerCase().slice(0, 60))
    const byline = single && published !== null && (statesDay(text.slice(0, BYLINE_CHARS), published) || (at >= 0 && statesDay(text.slice(Math.max(0, at - 300), at + 300), published)))
    if (byline && published !== null) {
      const earlier = earliestStamp(blocks, published)
      if (!olderThanWindow(earlier)) return { day: published, proof: 'page_bound', note: 'the page\'s publication stamp and its visible byline state the same day' }
      held = `the page's own markup carries an earlier ${earlier}, so the piece was republished or backdated`
    }
    // A publication stamp with no byline that agrees never dates an item (it is a label of the page, lib/scan/page-timing.ts), but
    // it does say how old the page is: a page stamped older than the window is not where a new item is dated. (A front page's or a
    // listing's stamp is the website's own and says nothing about the items it lists.)
    const stamped = held === null && published !== null ? reasonAgeDays(published, now) : null
    if (stamped !== null && stamped > windowDays) return { day: null, stale: true, why: `the page's own markup is stamped ${published}, ${stamped} days ago, which is older than the last ${windowDays} days; when the page lists several items, open the item's own page` }
  }
  if (held) return { day: null, why: held }
  const cued = single ? resolveTiming(text, quote, null, now.getUTCFullYear()).published : null
  if (cued) return { day: cued, proof: 'page_bound', note: 'a "Posted" or "Published" line on the page states the day' }
  // Beside the quote: the day the model named when the page prints it there, else the only day printed there. A day after an edit
  // or copyright label is the page's own, and a day still to come is an event the item announces, not the day of the item.
  const today = now.toISOString().slice(0, 10)
  const places = daysBesideQuote(text, quote).map(place => [...new Set(place.filter(d => !NOT_EVENT.test(d.before.slice(-30)) && d.day <= today).map(d => d.day))])
  const none = claimed ? `the page does not print ${claimed} by the quote and its own markup does not declare it` : 'the page prints no day by the quote and declares none in its own markup'
  if (!own) {
    // Someone else's page speaks of many organisations: the day beside the quote may be a neighbour's. It counts only when the
    // page's own statement ties it to this organisation - in the quote's sentence, or in one that names it and tells the same thing.
    const stated = [...new Set([...(claimed && claimed <= today ? [claimed] : []), ...places.flat()])].filter(day => names.some(name => eventDateBound(day, text, quote, name).bound))
    const tied = claimed && stated.includes(claimed) ? claimed : stated.length === 1 ? stated[0] : null
    return tied ? { day: tied, proof: 'page_bound', note: 'the page states the day in its statement about this organisation' } : { day: null, why: stated.length > 1 ? `the page states more than one day for this organisation by the quote (${stated.join(', ')}); name the item's own day` : places.flat().length ? 'the page prints a day by the quote, but not in a statement about this organisation' : none }
  }
  const beside = claimed && places.some(days => days.includes(claimed)) ? claimed : places.find(days => days.length === 1)?.[0] ?? null
  if (!beside) return { day: null, why: none }
  if (dateRivals(text, quote, beside).conflict) return { day: null, why: DATE_UNCERTAIN_NOTE }
  return { day: beside, proof: 'page_bound', note: 'the date is printed on the page beside the quote' }
}

export function checkDatedReason(lead: { company: string; domain: string | null }, names: readonly string[], claim: ReasonClaim, page: ReasonPage, opts: { now: Date; windowDays: number }): ReasonVerdict {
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
  const found = establishedDay({ ...page, text: page.text }, quote, claimed, opts.now, opts.windowDays, own, everyName)
  if (found.day === null) return found.stale ? refused(found.why) : { state: 'undated', reason: kept(null, null, null), why: found.why }
  const older = eventYears(quote).filter(year => year <= Number(found.day.slice(0, 4)) - 2)
  if (older.length) return { state: 'undated', reason: kept(null, null, null), why: `the quote itself names ${Math.min(...older)}, an earlier year than the page's day ${found.day}` }
  const age = reasonAgeDays(found.day, opts.now)
  if (age === null || age < 0) return { state: 'undated', reason: kept(null, null, null), why: `the page dates the item ${found.day}, which is in the future` }
  if (age > opts.windowDays) return refused(`the item is dated ${found.day}, ${age} days ago; only an item from the last ${opts.windowDays} days is a reason to write now`)
  return { state: 'dated', reason: kept(found.day, found.proof, found.note) }
}
