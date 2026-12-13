// The dated reason to contact a buyer now: the most recent public item about that organisation (something it announced, posted,
// published, advertised or was reported doing), with the page that shows it and the item's day. The research agent proposes one; this
// decides what of it is kept. Pure: no reads, no model, no clock of its own. Nothing here is taken on the model's word.
//   kept at all   the quote stands on the page that was fetched, and the page is about this organisation: a page of its own website,
//                 or a page elsewhere whose statement holding the quote, or whose title, names it.
//   dated         the day comes from that same page, by the date rules the product already has, in this order:
//                   1. the page's own typed markup: the article node that names this page, or the page's only publication day
//                      (lib/discover/check.ts structuredDayIn); a job posting's own datePosted (datesThisPosting);
//                   2. the page's publication stamp together with a visible byline that states the same day (lib/scan/own-post-date.ts);
//                   3. a "Posted / Published" line printed at the top or by the quote (lib/scan/page-timing.ts resolveTiming);
//                   4. a day printed beside the quote, unless two or more other dates stand there too (lib/discover/reason-dates.ts).
//                 Markup counts only on one item's own page, never on a front page or a listing. An update, review or copyright
//                 stamp is never the item's day; a republished or backdated piece, and a quote that names an earlier year, keep none.
//   in the window not in the future, and not older than the window the caller passes (reason-dates.ts datedReasonWindowDays).
// An item whose day the page does not establish is kept without a date. An item older than the window is refused: it is history,
// and saying so lets the research look for a newer one.
import { companyOnPage, datesThisPosting, quoteStatements, structuredDayIn, type DatedReason } from '../discover/check.ts'
import { DATE_UNCERTAIN_NOTE, dateRivals, daysBesideQuote, reasonAgeDays } from '../discover/reason-dates.ts'
import { eventYears } from '../scan/date-in-text.ts'
import { BYLINE_CHARS, earlierStamp, isFrontOrListingAddress, statesDay } from '../scan/own-post-date.ts'
import { NOT_EVENT, resolveTiming } from '../scan/page-timing.ts'
import { sameWebsite } from './buyer-candidate-filter.ts'

export const REASON_TEXT_MAX = 300, REASON_QUOTE_MAX = 400, REASON_URL_MAX = 500
export interface ReasonClaim { reason: string; quote: string; url: string; day: string | null }
export interface ReasonPage { url: string; title: string | null; text: string | null; published?: string | null; structured?: string[] }
export type ReasonVerdict =
  | { state: 'dated'; reason: DatedReason }
  | { state: 'undated'; reason: DatedReason; why: string }
  | { state: 'refused'; why: string }

type Established = { day: string; proof: 'page_bound' | 'page_structured'; note: string } | { day: null; why: string }
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/

// One stored line: whitespace flattened, cut at the last sentence end inside the limit when there is one.
function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= REASON_TEXT_MAX) return flat
  const head = flat.slice(0, REASON_TEXT_MAX), end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '))
  return end >= 60 ? head.slice(0, end + 1) : head
}

function establishedDay(page: { url: string; text: string; published?: string | null; structured?: string[] }, quote: string, claimed: string | null, now: Date): Established {
  const address = URL.parse(page.url), blocks = page.structured ?? [], text = page.text.replace(/\s+/g, ' ')
  const published = page.published && ISO_DAY.test(page.published) ? page.published : null
  let held: string | null = null
  if (!isFrontOrListingAddress(page.url)) {
    const article = structuredDayIn(blocks, now, false, address)
    if (article && (article.names_page || published === article.day)) {
      if (!article.earlier) return { day: article.day, proof: 'page_structured', note: `the page's own typed ${article.field} states the day` }
      held = `the page's own markup carries an earlier ${article.earlier}, so the piece was republished or backdated`
    }
    const posting = structuredDayIn(blocks, now, true, address)
    if (posting && datesThisPosting(posting, text, address)) return { day: posting.day, proof: 'page_structured', note: `the page's own typed ${posting.field} states the day` }
    const at = text.toLowerCase().indexOf(quote.replace(/\s+/g, ' ').toLowerCase().slice(0, 60))
    const byline = published !== null && (statesDay(text.slice(0, BYLINE_CHARS), published) || (at >= 0 && statesDay(text.slice(Math.max(0, at - 300), at + 300), published)))
    if (byline && published !== null) {
      const earlier = earlierStamp(blocks, published)
      if (!earlier) return { day: published, proof: 'page_bound', note: 'the page\'s publication stamp and its visible byline state the same day' }
      held = `the page's own markup carries an earlier ${earlier}, so the piece was republished or backdated`
    }
  }
  if (held) return { day: null, why: held }
  const cued = resolveTiming(text, quote, null, now.getUTCFullYear()).published
  if (cued) return { day: cued, proof: 'page_bound', note: 'a "Posted" or "Published" line on the page states the day' }
  // Beside the quote: the day the model named when the page prints it there, else the only day printed there. A day after an edit
  // or copyright label is the page's own, and a day still to come is an event the item announces, not the day of the item.
  const today = now.toISOString().slice(0, 10)
  const places = daysBesideQuote(text, quote).map(place => [...new Set(place.filter(d => !NOT_EVENT.test(d.before.slice(-30)) && d.day <= today).map(d => d.day))])
  const beside = claimed && places.some(days => days.includes(claimed)) ? claimed : places.find(days => days.length === 1)?.[0] ?? null
  if (!beside) return { day: null, why: claimed ? `the page does not print ${claimed} by the quote and its own markup does not declare it` : 'the page prints no day by the quote and declares none in its own markup' }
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
  const found = establishedDay({ ...page, text: page.text }, quote, claimed, opts.now)
  if (found.day === null) return { state: 'undated', reason: kept(null, null, null), why: found.why }
  const older = eventYears(quote).filter(year => year <= Number(found.day.slice(0, 4)) - 2)
  if (older.length) return { state: 'undated', reason: kept(null, null, null), why: `the quote itself names ${Math.min(...older)}, an earlier year than the page's day ${found.day}` }
  const age = reasonAgeDays(found.day, opts.now)
  if (age === null || age < 0) return { state: 'undated', reason: kept(null, null, null), why: `the page dates the item ${found.day}, which is in the future` }
  if (age > opts.windowDays) return refused(`the item is dated ${found.day}, ${age} days ago; only an item from the last ${opts.windowDays} days is a reason to write now`)
  return { state: 'dated', reason: kept(found.day, found.proof, found.note) }
}
