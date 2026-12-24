import { jsonLdBodies, stripHtml, visibleHtml } from '../page-markup.ts'
import { fetchPublicHtml } from '../net/public-fetch.ts'
import { atsPostingRef, type AtsRecord } from '../sources/ats-posting.ts'
import { sameCompanyName } from '../connectors/free-site-finder.ts'
import { sameWebsite } from '../search/buyer-candidate-filter.ts'
// Reads a lead's proof page ourselves and labels the lead. It never hides one (launch brief, Step 3): a page we could not
// read, or that does not name the company, lowers what we say about the lead and is shown to the user as such.
import type { DiscoveredLead, SeenPage } from './agent.ts'
import { directEmployerConflict, siteNamesCompany } from './enrich.ts'
import { pageReadings } from './page-copies.ts'
import { emailsInText } from '../outreach/published-email.ts'
import { revealEmails } from '../people/email-reveal.ts'
import { fetchPageDetailed, htmlToText } from '../scan/fetch-page.ts'
import { publicPeople } from '../contacts/public-schema.ts'
import { expiredPostingMarker } from '../scan/closed-job.ts'
import { dateMentions, eventYears } from '../scan/date-in-text.ts'
import { dayStatedForEvent, eventDateBound } from '../scan/event-date-binding.ts'
import { discoveryHiringDateProven, isDiscoveryHiringLead } from '../scan/timing-proof.ts'
import { discoveryHiringSignal } from '../scan/hiring-lead.ts'
import { atsDate, careersAtsDate, postingExpired } from './ats-dates.ts'
import { dateRivals, namesOtherMonth, reasonAgeDays, reasonLimitDays, reasonStale } from './reason-dates.ts'

// confirmed: the page text (as Claude's reader returned it, or as dazl fetched it) names the company.
// listed: the page came back in the run's search results with the company in its title, but nobody could read its text.
// company_not_on_page: the text was read and does not name the company. unseen: the run never saw this URL and dazl could not read it.
// 'gone': the proof address answers 'not found', or the page it serves says the job or page no longer exists (staging 2026-11-23: a 404
// and a 'Job not found' page were shown as verified proof). A page that is gone proves nothing, whatever a search result still says.
export type ProofState = 'confirmed' | 'listed' | 'company_not_on_page' | 'unseen' | 'gone'
// date_source distinguishes a date taken from an opened source from the search index's day for the page itself.
// date_on_page records whether the exact calendar day was found in the proof page's text.
export interface CheckedLead extends DiscoveredLead { phones?: string[]; likely_email?: string | null; likely_email_source_url?: string | null; buyer_excluded?: 'competitor'; request_reply?: string; contact_research?: {reason:string; pages_read:number; team_pages_read:number; linkedin_match:boolean; turns?:number}; proof: ProofState; proof_read_by: 'reader' | 'dazl' | null; quote_on_page: boolean; signal_seen: boolean; claim_lacks: string[]; date_on_page: boolean; date_on_page_field?: string | null; page_age: string | null; date: string | null; date_source: 'page' | 'index' | null; date_proof?: 'ats_structured' | null; date_record_url?: string | null; reason_age_days?: number; reason_stale?: true; reason_date?: string; date_certain?: false; signal_by?: 'claude'; proof_check?: 'spend_cap' | 'unavailable'; unconfirmed_conditions?: string[]; contradicted_conditions?: string[]; qualification?: Qualification; listed_site?: string }
// Contact depth (2026-12-14): the company qualified against the seller's customer profile before its contact research. quote is
// the one sentence the verdict rests on, printed on a page read for this company.
export interface Qualification { verdict: 'MATCH' | 'NO' | 'UNSURE'; score: number; quote: string; url: string; sells: string | null; sells_to: string | null }
// A lead is shown when its proof is confirmed or listed (launch brief, Step 3). Everything else about it only changes its label.
// ...and something the run actually saw speaks of the SIGNAL, not just of the company (signal_seen, set by the checks below):
//   - a page whose text was read: the words the run quoted as evidence are in that text, and in one place where they stand the page's
//     own statements that hold them (quoteStatements) state the signal line, every distinguishing word of it (statesSignal);
//   - a page nobody could read: the search result's own title names the company and states that line.
// claim_lacks: the words of the signal line that proof does not carry (empty when it carries them all); with the quote in several
// places, those of the place that lacks fewest.
// A date is never support. The day the search index gives a page, and a day-of-month number found somewhere on a page, only label
// the lead (date, date_source, date_on_page): a recently indexed directory profile, or a company page that happens to print the
// year and a number, says nothing about the signal (#1571, review of #1575). Such a lead goes to the user's review.
// GetFoolish/dazl-qa#16 (lib/discover/reason-dates.ts). reason_age_days: how many days old the lead's date is. reason_stale: that date was
// older than the limit in force, or in the future, and was taken off the lead (date is null; reason_date keeps the day for the record).
// date_certain false: the day is printed by the quote among two or more other dates, so it may be another item's; date_on_page is false.
// GetFoolish/dazl-qa#15: ...and its proof does not contradict a condition the request states (contradicted_conditions). A condition the
// proof merely does not show (unconfirmed_conditions) is a label on the card and never hides the lead.
export const isShown = (l: CheckedLead): boolean => (l.proof === 'confirmed' || l.proof === 'listed') && l.signal_seen && !l.contradicted_conditions?.length

// A page stores punctuation and accented letters as entities ("it&#x27;s", "caf&eacute;"); a person reads the character, and so does a quote
// taken from the page. Decoded after the tags are gone and in one pass, so escaped markup stays text. An accented letter becomes its plain
// letter, which is what fold() makes of it anyway; an entity this does not know is left as written.
const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', ndash: '–', mdash: '—', hellip: '…' }
const entities = (s: string) => s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, e: string) => {
  if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? /^([a-z])(?:acute|grave|circ|uml|tilde|cedil|ring|caron|slash)$/i.exec(e)?.[1] ?? whole
  const cp = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1))
  return cp > 0 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff) ? String.fromCodePoint(cp) : ' '
})
// Blocks stay apart (one line each), so a statement never runs on into the next heading, list item or paragraph. A line break in the
// HTML source is not structure (a paragraph is often wrapped mid-sentence), so source whitespace is flattened before the blocks are cut.
const blockTag = /^(?:p|div|h[1-6]|li|ul|ol|dl|dt|dd|tr|td|th|table|section|article|header|footer|nav|aside|main|blockquote|figure|figcaption|title|br|hr)$/
const text = (html: string) => entities(stripHtml(html.replace(/\s+/g, ' '), (_, tag) => blockTag.test(tag) ? '\n' : ' '))
  .replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n')
const fold = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

// One word, two spellings: a name written "Centre" is the name written "Center" (also theatre/theater, harbour/harbor,
// organisation/organization, catalogue/catalog). Each word of already-folded text is brought to one spelling; both sides of a
// comparison go through it, so it can only join two spellings of the same word. Used for an organisation's NAME only.
export const oneSpelling = (folded: string) => folded.split(' ').map(w =>
  w.length >= 6 && w.endsWith('tre') ? w.slice(0, -2) + 'er'
  : w.length >= 6 && w.endsWith('our') ? w.slice(0, -3) + 'or'
  : w.length >= 7 && /is(?:e|ed|es|ing|ation|ations)$/.test(w) ? w.replace(/is(e|ed|es|ing|ation|ations)$/, 'iz$1')
  : w.length >= 7 && w.endsWith('ogue') ? w.slice(0, -2)
  : w).join(' ')
// The company is on the page when its name appears, or when the words of its name (ignoring very short ones) all do.
export function companyOnPage(company: string, page: string): boolean {
  const c = oneSpelling(fold(company)), p = ` ${oneSpelling(fold(page))} `
  if (!c) return false
  if (p.includes(` ${c} `)) return true
  const words = c.split(' ').filter(w => w.length > 2)
  return words.length > 0 && words.every(w => p.includes(` ${w} `))
}
// The words of a text that carry meaning for matching: four letters or more, or any token with a digit ("12m", "2026"), each reduced
// to a plain stem so "opening", "opens" and "opened" are the word "open", and "raise" is the word "raised" and "raising" are (the
// plain form of such a verb ends in an e its other forms drop: without this "to hire 40 engineers" did not state "Hiring 40 engineers").
const stem = (w: string) => { for (const suf of ['ing', 'ed', 'es', 's']) if (w.endsWith(suf) && w.length - suf.length >= 3) return w.slice(0, -suf.length); return w.endsWith('e') ? w.slice(0, -1) : w }
// An amount is one word however it is written: "$12 million", "12-million" and "$12M" are all "12m". A funding page prints one form in
// its headline and the other in its text, and the signal line uses either (#1575: "has raised $12 million" did not state "Raised $12M").
const amounts = (s: string) => s.replace(/(\d)[\s-]?(million|mln|mn|billion|bn|thousand)\b/gi, (_, d: string, u: string) => d + (/^b/i.test(u) ? 'b' : /^t/i.test(u) ? 'k' : 'm'))
// Words that only join other words say nothing a proof could carry or lack; with every word of the line required, they must not count.
const JOINING = new Set('with,from,that,this,these,those,than,then,them,they,their,there,here,into,onto,upon,over,under,about,after,before,between,through,during,within,without,across,against,among,around,behind,beside,beyond,toward,towards,until,while,when,where,which,what,whose,whom,will,would,could,should,shall,might,must,have,having,been,being,were,does,also,plus,both,each,either,neither,some,such,very,just,only,itself,themselves,because,although,though,however,along,alongside'.split(','))
const content = (s: string): string[] => fold(amounts(s)).split(' ').filter(w => (w.length >= 4 && !JOINING.has(w)) || /\d/.test(w)).map(stem)
// Two stems are the same word when equal, or when they share their first five letters ("expansion" / "expand").
const same = (a: string, b: string) => a === b || (a.length >= 5 && b.length >= 5 && a.slice(0, 5) === b.slice(0, 5))
// The signal's own words (the company's name left out), how many of them a text carries, and which it lacks (as stems).
export function signalWordsIn(signal: string, company: string, textToSearch: string): { want: number; found: number; missing: string[] } {
  const name = new Set(content(company))
  const want = [...new Set(content(signal).filter(w => !name.has(w)))]
  const have = content(textToSearch)
  const missing = want.filter(w => !have.some(h => same(w, h)))
  return { want: want.length, found: want.length - missing.length, missing }
}
// A text states the signal when it carries EVERY distinguishing word of the signal line. No proportion, and no part of the line is set
// aside: each of those let a claim through without its own words (both reviews of #1575). Three in four let detail outvote the claim
// ("Opening a second clinic at 14 Main Street, open Monday to Friday" on address-and-hours text); judging only a first statement let a
// place stand in for it ("... clinic Toronto Ontario, opening a second clinic." on the same text). A line that says more than its proof
// does goes to the user's review, with the words its proof lacks (claim_lacks).
// Polarity and cessation cues make word overlap inconclusive. Only the entailment judge can
// decide whether a quoted statement with one of these cues actually supports the signal.
const POLARITY_CUE = /(?:^| )(?:not|no|never|without|stopped|ceased|ended|paused|halted|pas|jamais|nunca|sin|nao|nicht)(?= |$)/
export function statesSignal(signal: string, company: string, textToSearch: string): boolean {
  const { want, missing } = signalWordsIn(signal, company, textToSearch)
  return want > 0 && missing.length === 0 &&
    !POLARITY_CUE.test(fold(textToSearch)) && !/n['’]t\b/i.test(textToSearch)
}
// A statement states itself: when the signal line IS the page's own statement, word for word, a polarity cue inside it ("weddings
// like no other", "without a contract") changes nothing. The cue only makes a paraphrase uncertain.
const sameWords = (a: string, b: string) => fold(a).replace(/[^\p{L}\p{N}]+/gu, ' ').trim() === fold(b).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
function statesItself(signal: string, company: string, statement: string): boolean {
  const { want, missing } = signalWordsIn(signal, company, statement)
  return want > 0 && missing.length === 0 && sameWords(signal, statement)
}
// When the quoted evidence IS on a read page and its statements do not carry every word of the signal line, the words cannot settle
// it either way. Measured on staging, 2026-11-23 (commit 96111ddd, two real searches, 15 leads): the every-word rule alone showed 1
// of 15, although 12 had their quote on a page naming the company (the companies' own sites and job postings). The engine's signal
// line runs 6 to 23 distinguishing words (an address, "posted 7 days ago") and no one statement holds them all. A count of shared
// words cannot tell those from a sentence of address and opening hours quoted for an "opening" claim (both share 4 or more). So that
// one question is put to Claude (lib/discover/entail.ts): does this quoted text state the claim's event? Without an asker (tests,
// the replay script) the every-word rule decides alone, as before.
// GetFoolish/dazl-qa#15: the same question may also carry the conditions the request states (lib/discover/conditions.ts). An asker that
// was given some answers with the ones the text contradicts and the ones it does not show; one that answers only yes or no said nothing
// about them.
export interface SignalAnswer { yes: boolean; contradicted: string[]; unconfirmed: string[] }
export type AskSignal = (signal: string, company: string, statements: string[], page?: string, conditions?: readonly string[]) => Promise<boolean | 'spend_cap' | 'unavailable' | SignalAnswer>
// The page's own statements: a line or block, cut again where a full stop, question mark, exclamation mark or semicolon ends one.
const statements = (page: string): string[] => page.split(/\n+/).flatMap(line => {
  const out: string[] = []; let start = 0
  // "am 30. Oktober 2026" is one date, not the end of a sentence (#2250).
  const localDays = /\d\.\s*\p{L}/u.test(line) ? dateMentions(line).filter(m => m.local) : []
  for (const boundary of line.matchAll(/[.!?…;]\s+/g)) {
    const at = boundary.index
    if (localDays.some(m => at > m.index && at < m.end)) continue
    // A printed date such as "Sept. 10, 2026" is one lexical unit,
    // not two independent assertions. Do not join ordinary full stops.
    if (line[at] === '.' && /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)$/i.test(line.slice(Math.max(0, at - 5), at)) && /^\s+(?:0?[1-9]|[12]\d|3[01])(?:,\s*|\s+)(?:19|20)\d{2}\b/.test(line.slice(at + 1))) continue
    out.push(line.slice(start, at + 1).trim()); start = at + boundary[0].length
  }
  out.push(line.slice(start).trim())
  return out.filter(Boolean)
})
// The quoted evidence must be contiguous after formatting normalization, even if its edges clip a word. An explicit ellipsis can omit
// words inside a single statement, but each quoted fragment must still occur there in order.
// This, not the run's excerpt, is what a claim is judged against: an excerpt stops where the run cut it (300 characters at most), and
// words in an excerpt that the page does not print are not evidence. A word in the next statement is not this statement's word.
// Each place is its own evidence and is judged alone. The same words often stand in several places (a heading, a menu, two unrelated
// sentences); pooling them let one place's words finish another's claim (review of #1575 at 0db467b5).
export function quoteStatements(quote: string | null, page: string): string[] {
  const q = fold(quote ?? '')
  if (q.length < 12) return []
  const all = statements(page)
  const parts: string[] = [], starts: number[] = [], statementIndices: number[] = []
  let offset = 0
  all.forEach((statement, i) => {
    const part = fold(statement)
    if (!part) return
    parts.push(part)
    starts.push(offset)
    statementIndices.push(i)
    offset += part.length + 1
  })
  const normalized = parts.join(' ')
  const places = new Set<string>()
  let first = 0, last = 0
  for (let at = normalized.indexOf(q); at >= 0; at = normalized.indexOf(q, at + 1)) {
    while (starts[first + 1] <= at) first++
    const end = at + q.length - 1
    while (starts[last + 1] <= end) last++
    places.add(all.slice(statementIndices[first], statementIndices[last] + 1).join(' '))
  }
  if (places.size === 0) {
    const fragments = (quote ?? '').split(/…|\.{3}/).map(fold).filter(Boolean)
    if (fragments.length > 1) for (const statement of all) {
      const line = ` ${fold(statement)} `
      let next = 0
      if (fragments.every(fragment => {
        const start = line.indexOf(` ${fragment} `, next)
        if (start < 0) return false
        next = start + fragment.length + 1
        return true
      })) places.add(statement)
    }
  }
  return [...places]
}
export const quoteOnPage = (quote: string | null, page: string): boolean => quoteStatements(quote, page).length > 0
// The quote is one whole statement the page prints, edge to edge: not a run of words cut out of one ("It is false that X sells
// tents" read back as "X sells tents"), and not two statements run together. Case, accents and punctuation aside.
export const wholeStatementOnPage = (quote: string | null, page: string): boolean => {
  const q = fold(quote ?? '')
  return !!q && statements(page).some(statement => fold(statement) === q)
}

// The same rule on text that keeps the page's own line breaks, where a full stop or semicolon inside a statement does not end it: the
// next word is in lower case ("Groves Ltd. has provided"), or the stop belongs to a short form ("Wm. Groves", "St. Mary").
const SHORT_FORM = /(?:^|[\s(])(?:inc|co|corp|[b-df-hj-np-tv-z]{1,4})$/i
export const wholeLineStatement = (quote: string | null, lined: string): boolean => {
  const q = fold(quote ?? '')
  return !!q && lined.split(/\n+/).some(line => {
    let start = 0
    for (const stop of line.matchAll(/[.!?…;]\s+/g)) {
      const next = stop.index + stop[0].length
      if (/^\p{Ll}/u.test(line.slice(next)) || (stop[0][0] === '.' && SHORT_FORM.test(line.slice(start, stop.index)))) continue
      if (fold(line.slice(start, next)) === q) return true
      start = next
    }
    return fold(line.slice(start)) === q
  })
}

// Match a complete date mention and exclude labels for edits and copyright notices.
const EDIT_DATE_PREFIX = /(?:\b(?:updated|modified|copyright)\b|©)(?:\s+(?:on|at|as of))?[\s:(|·,–—-]*(?:(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\.?[\s,]+)?(?:\d{1,2}:\d{2}(?:\s*(?:a\.?m\.?|p\.?m\.?))?(?:\s+[a-z]{2,5})?[\s,]+)?[\s:(|·,–—-]*$/i

export function dayOnPage(day: string | null, page: string): boolean {
  if (!day) return false
  return dateMentions(page).some(mention => mention.day === day &&
    !EDIT_DATE_PREFIX.test(page.slice(Math.max(0, mention.index - 40), mention.index)))
}

// The search index's age for a page ("69 days ago", "3 hours ago", "October 14, 2026", an ISO day) as a calendar day, or null.
export function pageAgeDay(age: string | null | undefined, now: Date = new Date()): string | null {
  const a = (age ?? '').trim()
  if (!a) return null
  const rel = /^(\d{1,5})\s+(minute|hour|day|week|month|year)s?\s+ago$/i.exec(a)
  if (rel) {
    const n = Number(rel[1]), unit = rel[2].toLowerCase()
    const days = unit === 'minute' || unit === 'hour' ? 0 : unit === 'day' ? n : unit === 'week' ? n * 7 : unit === 'month' ? n * 30 : n * 365
    return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10)
  }
  const t = Date.parse(a)
  return Number.isNaN(t) || t > now.getTime() + 86_400_000 ? null : new Date(t).toISOString().slice(0, 10)
}
const indexDate = (page_age: string | null, now: Date): Pick<CheckedLead, 'date' | 'date_source'> => {
  const d = pageAgeDay(page_age, now)
  // #1571: a search index dates a page by when it first saw it. For a long-lived page (a company's own site) that day can be years before
  // what the page says now, so an index day older than a year is not shown as the signal's date; the lead reads as missing a date instead.
  const stale = !!d && now.getTime() - Date.parse(`${d}T00:00:00Z`) > reasonLimitDays() * 86_400_000
  return d && !stale ? { date: d, date_source: 'index' } : { date: null, date_source: null }
}

// Public http(s) pages only: no credentials, no local or private hosts.
function publicUrl(raw: string): URL | null {
  try {
    const u = new URL(raw)
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null
    const h = u.hostname.toLowerCase()
    if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal') || /^[\d.]+$/.test(h) || h.includes(':')) return null
    return u
  } catch { return null }
}
// publicUrl only reads the address; a public-looking name can still resolve to an internal one or redirect there. So the check requests
// a page the model proposed only through the guarded transport (lib/net/public-fetch.ts): it looks the host up, refuses any non-public
// answer, checks each redirect hop again and, with the default fetch, connects to the address it checked. An injected fetch (a test's,
// the alternate recheck's in run.ts, trace capture's) still gets only hosts that looked public, but makes its own connection.
// identity: the pinned request does not decompress a body.
const PAGE_HEADERS = { 'user-agent': 'Mozilla/5.0 (compatible; dazl/1.0; +https://dazl.ai)', accept: 'text/html,application/xhtml+xml', 'accept-encoding': 'identity' }
const readProposedPage = (u: URL, fetchImpl: typeof fetch, timeoutMs: number) => fetchPublicHtml(u.href, {
  fetchImpl: fetchImpl === fetch ? undefined : fetchImpl, headers: PAGE_HEADERS, accept: null, timeoutMs, maxBytes: 1_500_000,
}).catch((): Awaited<ReturnType<typeof fetchPublicHtml>> => ({ error: 'blocked' }))

// A citation from the model is a candidate. Only the text of that exact page can prove it.
export async function checkEmailSource<T extends Pick<DiscoveredLead, 'email' | 'email_source_url'> & Partial<Pick<DiscoveredLead, 'company' | 'domain' | 'person' | 'title'>>>(
  lead: T, seen: SeenPage[], read: (url: string) => Promise<({ text: string } & Partial<SeenPage>) | null> = readEmailPage,
): Promise<T> {
  const { email, email_source_url: source } = lead
  const url = source && publicUrl(source)
  if (email && url) {
    const key = emailPageKey(url)
    let page = !atsPostingRef(url.href) ? seen.find(item => emailPageKey(item.url) === key && ((item.text && emailInPageText(email, item.text)) || item.structured_contacts?.some(person => person.email?.toLowerCase() === email.toLowerCase()))) : undefined
    if (!page) {
      const fetched = await read(url.href).catch(() => null)
      if (fetched?.text && emailInPageText(email, fetched.text)) page = { url: source!, title: null, page_age: null, ...fetched }
    }
    // Every reading of the cited page this run holds is checked, not only the one that proves the address (lib/discover/page-copies.ts).
    const readings = page ? [page, ...seen.filter(item => item !== page && emailPageKey(item.url) === key)].flatMap(pageReadings) : []
    // The buyer's own staff heading shields a contact only on an established buyer website, one whose address spells the buyer's
    // name, as verifyContact's established domain: a model-proposed domain is not proof of the buyer's own site.
    const { company, domain, person } = lead
    const own = company && domain && siteNamesCompany(company, domain, '') ? domain : null
    if (page && (!company || !person || !directEmployerConflict(company, person, lead.title ?? null, email, { ...page, copies: readings.slice(1) }, own))) return lead
  }
  return { ...lead, email: null, email_source_url: null }
}

async function readEmailPage(url: string): Promise<{ text: string } | null> {
  const key = emailPageKey(url)
  const page = await fetchPageDetailed(url, async () => null, AbortSignal.timeout(8_000), {
    allow: next => emailPageKey(next) === key,
    blocked: () => {},
    includeEmailLinks: true,
    preferLiteralAts: true,
  })
  return 'text' in page && !page.board ? page : null
}

function emailPageKey(raw: string | URL): string | null {
  const url = typeof raw === 'string' ? publicUrl(raw) : raw
  if (!url) return null
  url.hash = ''
  return url.href
}

function emailInPageText(email: string, body: string): boolean {
  const normalized = revealEmails(entities(body.replace(/&commat;/gi, '@').replace(/&period;/gi, '.')))
  return emailsInText(normalized).some(address => address.toLowerCase() === email.toLowerCase())
}

// Two URLs are the same page when host (without www.), path (without a trailing slash) and query match.
const pageKey = (raw: string): string => { try { const u = new URL(raw); return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}` } catch { return raw } }

// A page that says its own content is gone: a short page whose words are a not-found or closed-posting notice. Long pages are never judged
// this way (a live page may mention that another role was filled).
// Since a gone page's lead is dropped, not only labelled (lib/scan/runner.ts, review of PR #1687), the words must be a notice and not
// ordinary text: a bare "404" is also a street number ("opening at 404 Yonge Street"), "not found" alone is also a sentence, and "the
// CFO position has been filled" is the very news a new-leader search looks for. Those no longer count; "this position has been
// filled" still does (TAKEN_DOWN below), as does an address that answers 404 or 410 (checkLead).
// Second review: a bare "no longer available" or "does not exist" is also ordinary text ("the old Queen St clinic is no longer
// available; the new one opens 3 Dec"), so those count only when the sentence is about a page, job or listing. A notice this
// misses leaves its lead in review, which is the safe side.
const GONE = /\b(?:job|page|position|posting|listing|role|opening|vacancy)\s+(?:was\s+|is\s+|has\s+been\s+)?(?:not\s+found|no\s+longer\s+(?:available|open|active|accepting\s+applications)|removed|expired)\b|\b(?:error\s+404|http\s+404|404\s+(?:error|not\s+found|page\s+not\s+found)|page\s+not\s+found)\b|^(?:404\s*[-:|]?\s*)?not\s+found\.?$|\b(?:page|job|posting|listing|position|role|vacancy)\b[^.!?]{0,60}\b(?:(?:doesn't|does\s+not)\s+exist|no\s+longer\s+exists)\b/i
// A notice that THIS listing is gone, specific enough to trust on a long page too when it stands near the top (a job board keeps its
// header, footer and "similar jobs" around the notice; Quest, staging 2026-11-23: a listing "recently taken down" was shown as proof).
const TAKEN_DOWN = /\bthis\s+(?:job\s+)?(?:job|listing|posting|position|role|opening|vacancy|page)\s+(?:was|is|has\s+been)\s+(?:recently\s+)?(?:taken\s+down|removed|closed|filled|expired|deleted|unpublished)\b|\bthis\s+(?:job\s+)?(?:job|listing|posting|position|role)\s+(?:is\s+)?no\s+longer\s+(?:available|open|active|listed|accepting\s+applications)\b|\b(?:job|listing|posting)\s+not\s+found\b|\b(?:was|been)\s+recently\s+taken\s+down\b/i
export const pageIsGone = (body: string): boolean => { const t = body.replace(/\s+/g, ' ').trim(); return (t.length < 1500 && GONE.test(t)) || TAKEN_DOWN.test(t.slice(0, 2500)) }
// "Posted 4d ago", "Posted: 3 days ago", "Published 2 weeks ago": the day that works out to, when the page prints exactly one such age.
// Several different ages on one page (a list of postings) give no date.
export function relativeDay(body: string, now: Date, hiringOnly = false): string | null {
  const days = new Set<number>()
  for (const m of body.matchAll(/\b(?:posted[\s:–—-]*|(?:published|listed|updated)\s*:?\s*)(?:on\s+)?(\d{1,3})\+?\s*(hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?)\s+ago\b/gi)) {
    if (hiringOnly && !/^posted\b/i.test(m[0])) continue
    // A label like "Posted 30+ days ago" gives a lower bound, not a posting date.
    if (hiringOnly && m[0].includes('+')) return null
    const n = Number(m[1]), u = m[2].toLowerCase()
    if (u.startsWith('h')) {
      const postedAt = now.getTime() - n * 3_600_000
      const utcDaysBack = Math.floor(now.getTime() / 86_400_000) - Math.floor(postedAt / 86_400_000)
      days.add(hiringOnly ? utcDaysBack : 0)
      continue
    }
    days.add(u.startsWith('d') ? n : u.startsWith('w') ? n * 7 : n * 30)
  }
  if (days.size !== 1) return null
  const [d] = [...days]
  return d > reasonLimitDays() ? null : new Date(now.getTime() - d * 86_400_000).toISOString().slice(0, 10)
}
function judge(lead: DiscoveredLead, body: string, by: 'reader' | 'dazl', page_age: string | null, now: Date, title: string | null): CheckedLead {
  if (pageIsGone(body) || expiredPostingMarker(publicUrl(lead.evidence_url), title, body)) return {
    ...lead, proof: 'gone', proof_read_by: by, page_age, quote_on_page: false, signal_seen: false, claim_lacks: [],
    email: null, email_source_url: null, date: null, date_source: null, date_on_page: false, date_on_page_field: null, date_proof: null, date_record_url: null,
  }
  // A read page supports the signal when the quoted evidence is on it and, in ONE place where it stands, the page's own statements
  // that hold it state the signal line. Places are never added together.
  const named = companyOnPage(lead.company, body), said = quoteStatements(lead.evidence_quote, body)
  const citedStatements = said.flatMap(statements)
  const nearest = citedStatements.map(s => signalWordsIn(lead.signal, lead.company, s)).sort((a, b) => a.missing.length - b.missing.length)[0] ?? signalWordsIn(lead.signal, lead.company, '')
  const hiring = isDiscoveryHiringLead(lead)
  const posted = hiring ? [...new Set(dateMentions(body).filter(mention =>
    /\bposted(?:\s+on)?[\s:–—-]*$/i.test(body.slice(Math.max(0, mention.index - 32), mention.index)),
  ).map(mention => mention.day))] : []
  // When extraction omitted a date, accept only a whole quoted sentence
  // that independently states this company's event and its single day.
  // Keep the posting-specific rules and never substitute a conflicting date.
  const quoteText = lead.evidence_quote ?? ''
  const explicit = !hiring && !lead.signal_date && named && said.length === 1 &&
    fold(said[0]) === fold(quoteText) && statesSignal(lead.signal, lead.company, said[0])
    ? dayStatedForEvent(body, said[0], lead.company, true)?.day : null
  const statedDay = hiring ? (posted.length === 1 ? posted[0] : null)
    : explicit && dayOnPage(explicit, body) ? explicit
    : dayOnPage(lead.signal_date, body) && eventDateBound(lead.signal_date, body, quoteText, lead.company).bound ? lead.signal_date : null
  // A day printed by the quote on a listing (two or more other dates close by) may belong to a neighbouring item: it stays on the lead
  // as an unconfirmed date. Not for a hiring lead (decided with the coordinator, GetFoolish/dazl-qa#16): a posting's day is tied to its
  // own "Posted" label above or to the board's record, and a posting normally prints a closing date and a start date beside it, so
  // the rule would unconfirm genuine posting days.
  const uncertain = !hiring && statedDay !== null && dateRivals(body, lead.evidence_quote, statedDay).conflict
  let day = statedDay
  if (!day && hiring && posted.length <= 1) day = relativeDay(body, now, true)
  if (!day && !hiring) {
    const boundDays = new Set<string>()
    for (const statement of said) {
      for (const age of statement.matchAll(/\b(?:(\d{1,3}\s*(?:hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?)\s+ago)|il\s+y\s+a\s+(\d{1,3})\s+jours?)\b/gi)) {
        const candidate = relativeDay(`Posted ${age[1] ?? `${age[2]} days ago`}`, now)
        if (!candidate) continue
        // Binding reads calendar days. Substitute only this occurrence in the evidence statement.
        const normalized = statement.slice(0, age.index) + candidate + statement.slice(age.index + age[0].length)
        const quote = (lead.evidence_quote ?? '').replace(age[0], candidate)
        if (dayOnPage(candidate, normalized) && eventDateBound(candidate, normalized, quote, lead.company).bound) boundDays.add(candidate)
      }
    }
    if (boundDays.size === 1) day = [...boundDays][0]
  }
  return { ...lead, ...(day ? { date: day, date_source: 'page' as const } : indexDate(page_age, now)), proof: named ? 'confirmed' : 'company_not_on_page', proof_read_by: by, page_age,
    quote_on_page: said.length > 0, signal_seen: named && citedStatements.some(s => statesSignal(lead.signal, lead.company, s) || statesItself(lead.signal, lead.company, s)), claim_lacks: nearest.missing, date_on_page: statedDay !== null && !uncertain, ...(uncertain ? { date_certain: false as const } : {}) }
}

// For metered Discovery, the judge decides whether the cited text supports the claim. A refusal or unavailable judge leaves it held.
async function settle(c: CheckedLead, body: string, ask?: AskSignal): Promise<CheckedLead> {
  if (!ask || c.proof !== 'confirmed' || !c.quote_on_page) return c
  const said = quoteStatements(c.evidence_quote, body).slice(0, 4).map(s => s.slice(0, 600))
  try {
    const decision = await ask(c.signal, c.company, said, pageKey(c.evidence_url))
    if (typeof decision === 'object') return { ...c, signal_seen: decision.yes, signal_by: 'claude', unconfirmed_conditions: decision.unconfirmed, ...(decision.contradicted.length ? { contradicted_conditions: decision.contradicted } : {}) }
    if (typeof decision !== 'boolean') return { ...c, signal_seen: false, proof_check: decision }
    return { ...c, signal_seen: decision, signal_by: 'claude' }
  } catch { return { ...c, signal_seen: false, proof_check: 'unavailable' } }
}
// The day a page states in its own structured data: a job posting's datePosted, else an article's datePublished (JSON-LD or a meta
// tag). Job boards print "Posted 4d ago" or nothing in the visible text and carry the real day here. Not dateModified (a template edit
// moves it), not a day in the future, not one more than a year old.
// #2004: the day the proof page states in its OWN typed markup, named so the proof can say which field it came from. A hiring signal
// takes a JobPosting's datePosted; any other signal takes an Article's datePublished, or that of a subtype of Article. dateModified is
// never read (a template edit moves it), a bare "datePublished" string with no node typing it is not evidence, and the age and future
// guards apply exactly as they do to a printed day.
// schema.org's own hierarchy, in one place, so a subtype counts by what it IS and never by which site publishes it: NewsArticle,
// SocialMediaPosting, Report, ScholarlyArticle and TechArticle are subtypes of Article; BlogPosting and DiscussionForumPosting are
// subtypes of SocialMediaPosting, LiveBlogPosting of BlogPosting; the six news subtypes are subtypes of NewsArticle. A public post
// carries its day as SocialMediaPosting.datePublished (production 2026-12: dated company posts were cited and left undated).
const SCHEMA_PARENT: Record<string, string> = {
  NewsArticle: 'Article', SocialMediaPosting: 'Article', Report: 'Article', ScholarlyArticle: 'Article', TechArticle: 'Article',
  BlogPosting: 'SocialMediaPosting', DiscussionForumPosting: 'SocialMediaPosting', LiveBlogPosting: 'BlogPosting',
  ReportageNewsArticle: 'NewsArticle', AnalysisNewsArticle: 'NewsArticle', OpinionNewsArticle: 'NewsArticle',
  BackgroundNewsArticle: 'NewsArticle', ReviewNewsArticle: 'NewsArticle', AskPublicNewsArticle: 'NewsArticle',
}
const schemaRoot = (type: string): string => {
  let t = type
  for (let i = 0; i < 8 && SCHEMA_PARENT[t]; i++) t = SCHEMA_PARENT[t]
  return t
}
// A typed day that is the moment of a read is the page stamping its own render time, never the day of an event (#2250; the owner's rule
// after production 2026-12-22: a page read date is never an event date). The reads are the check's own and, when the check reads the
// run's copy, the reader's: a stated time within a quarter hour of either, on either side, is that stamp. A bare day (or a midnight
// time) is one when it is a read's own calendar day: in the zone it states, or with none stated, in any zone from UTC-12 to UTC+14 -
// so a page posted that same day, or a bare day posted late the evening before, loses its date and keeps its lead. A time with no zone
// (a site's wall clock), or one Date.parse cannot read ("... UTC", "...Z[UTC]"), cannot be placed against a read and is taken as its
// bare day. A zoned time further off is left to the day rules: a news page read within the hour of publishing keeps its day, and a page
// that labels its local time as UTC can read hours ahead.
const READ_STAMP_MS = 15 * 60_000
const dayAt = (t: number, offsetMinutes: number): string => new Date(t + offsetMinutes * 60_000).toISOString().slice(0, 10)
function readStamp(raw: string, reads: number[]): boolean {
  const v = raw.trim(), day = v.slice(0, 10)
  const zone = /^\d{4}-\d{2}-\d{2}T00:00(?::00(?:\.0+)?)?(Z|[+-]\d{2}:?\d{2})$/i.exec(v)?.[1]
  if (zone) {
    const offset = /^z$/i.test(zone) ? 0 : (zone[0] === '-' ? -1 : 1) * (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(-2)))
    return reads.some(t => day === dayAt(t, offset))
  }
  const t = Date.parse(v)
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(v) || !Number.isFinite(t)) {
    return reads.some(read => day >= dayAt(read, -720) && day <= dayAt(read, 840))
  }
  return reads.some(read => Math.abs(t - read) <= READ_STAMP_MS)
}
// A site's home page (no path, or only a language and an index or home file, and no query beyond tracking and language) is the site's
// front door: the day its markup states is when the site or that page was made, never an event of a company it lists or describes
// (production 2026-12-22: a directory's home page dated a listed manufacturer by the directory's own publication day). Only common
// language codes count as a language segment: a two-letter path such as /hr or /ai is an ordinary page.
const LANGUAGE_SEGMENT = /^(?:ar|bg|ca|cs|da|de|el|en|es|et|fa|fi|fr|he|hi|hu|id|it|ja|ko|lt|lv|ms|nb|nl|no|pl|pt|ro|ru|sk|sl|sr|sv|th|tr|uk|vi|zh)(?:[-_](?:[a-z]{2}|[a-z]{4}|\d{3}))?$/i
const FRONT_FILE = /^(?:index|default|home)(?:\.[a-z]{3,4})?$/i
const FRONT_PARAM = /^(?:utm_[a-z0-9_]+|gclid|fbclid|msclkid|dclid|yclid|mc_cid|mc_eid|igshid|_hsenc|_hsmi|_ga|_gl|srsltid|amp|ref|source|lang|hl|locale)$/i
function siteHome(u: URL | null): boolean {
  if (!u) return false
  const seg = u.pathname.split('/').filter(Boolean)
  if (seg.length && LANGUAGE_SEGMENT.test(seg[0])) seg.shift()
  return (seg.length === 0 || (seg.length === 1 && FRONT_FILE.test(seg[0]))) && [...u.searchParams.keys()].every(k => FRONT_PARAM.test(k))
}
// A cited page that now redirects to its site's home page has been taken down, and the home page states nothing about the lead.
const movedHome = (landed: string | null | undefined, u: URL | null): boolean => !!landed && !!u && siteHome(URL.parse(landed)) && !siteHome(u)
// A public post, a forum thread or a live blog prints its replies or updates under it, and the one node states the first post's day:
// that day dates only a sentence the node's own text holds.
const POST_BODY = new Set(['SocialMediaPosting', 'DiscussionForumPosting', 'LiveBlogPosting'])
function postHolds(o: Record<string, unknown>, quote: string | null): boolean {
  const q = fold(entities(quote ?? ''))
  return !!q && ['articleBody', 'text', 'headline', 'description'].some(k => typeof o[k] === 'string' && fold(entities(o[k] as string)).includes(q))
}
export interface StructuredDay { day: string; field: string; title: string | null; url: string | null; postings: number; names_page?: boolean }
export function structuredDay(html: string, now: Date, hiringOnly: boolean, pageUrl: URL | null = null, quote: string | null = null, readAt: number | null = null): StructuredDay | null {
  return structuredEvidence(html, now, hiringOnly, pageUrl, quote, readAt).date
}
type PostingIdentity = Pick<StructuredDay, 'title' | 'url' | 'postings' | 'names_page'>
function structuredEvidence(html: string, now: Date, hiringOnly: boolean, pageUrl: URL | null, quote: string | null = null, readAt: number | null = null) {
  const reads = readAt === null ? [now.getTime()] : [now.getTime(), readAt]
  let found: StructuredDay | null = null, postings = 0, rendered = false
  let employer: string | null = null, postingTitle: string | null = null, postingText: string | null = null, postingUrl: string | null = null
  const expired: PostingIdentity[] = []
  const articleDays = new Set<string>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return }
    if (!value || typeof value !== 'object') return
    const o = value as Record<string, unknown>
    const types = (Array.isArray(o['@type']) ? o['@type'] : [o['@type']]).filter((t): t is string => typeof t === 'string')
    const posting = types.some(t => schemaRoot(t) === 'JobPosting')
    if (posting) {
      postings++
      const org = o.hiringOrganization
      const name = org && typeof org === 'object' ? (org as Record<string, unknown>).name : null
      employer = typeof name === 'string' ? name : null
      postingTitle = typeof o.title === 'string' ? o.title : null
      postingText = typeof o.description === 'string' ? o.description : null
      postingUrl = typeof o.url === 'string' ? o.url : null
    }
    const type = types.find(t => schemaRoot(t) === (hiringOnly ? 'JobPosting' : 'Article'))
    const field = hiringOnly ? 'datePosted' : 'datePublished'
    const raw = type ? o[field] : undefined
    if (type) {
      const page = o.mainEntityOfPage
      const names = typeof o.url === 'string' ? o.url : page && typeof page === 'object' && typeof (page as Record<string, unknown>)['@id'] === 'string' ? (page as Record<string, unknown>)['@id'] as string : typeof page === 'string' ? page : null
      const title = typeof o.title === 'string' ? o.title : null
      // Expiry is independent of publication. A mirror may keep the full
      // posting after the deadline, even if datePosted is absent or too old.
      if (hiringOnly && postingExpired(o.validThrough, now)) expired.push({ title, url: names, postings: 0 })
      else if (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)) {
        const stamp = readStamp(raw, reads)
        // A post the quote is not from (a reply, or another post the page embeds) is another statement: it gives no day, and its day is no
        // conflict with the day of the statement the quote is from.
        const otherPost = types.some(t => POST_BODY.has(t)) && !postHolds(o, quote)
        const day = stamp || otherPost ? null : validDay(Date.parse(`${raw.slice(0, 10)}T00:00:00Z`), now)
        // A careers page carries a related-jobs rail of other postings' nodes, and the rail can come first. The node that names THIS page is
        // the page's own posting and outranks any other; with no node naming it, the first node still wins and is checked later.
        const own = day ? namesThisPage(names, pageUrl) : false
        // An article in a related-stories list cannot date this page. Conflicting
        // publication days for the page itself are never broken by document order.
        const relevant = hiringOnly || !pageUrl || !names || own
        // A page that stamps its render time into its own node, or into one that names no page, has said nothing about when anything
        // happened, in that node or another. A related posting's node that names another page may carry a role really posted today.
        if (stamp && (!pageUrl || !names || namesThisPage(names, pageUrl))) rendered = true
        const calendar = raw.slice(0, 10)
        if (!hiringOnly && relevant && !otherPost) articleDays.add(calendar)
        if (day && day === calendar && relevant && (found === null || (own && !found.names_page))) found = { day, field: `${type}.${field}`, title, url: names, postings: 0, names_page: own }
      }
    }
    if (o['@graph']) visit(o['@graph'])
    if (o.mainEntity) visit(o.mainEntity)
  }
  for (const block of jsonLdBodies(html)) {
    try { visit(JSON.parse(block)) } catch { /* malformed structured data is not date evidence */ }
  }
  // Closing a posting requires stronger evidence than seeing its title in a
  // related-jobs sidebar. A node without a URL must name the main heading.
  const heading = expired.length && /<(?:h1|title)\b/i.test(html)
    ? text((/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html) ?? /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html))?.[1] ?? '')
    : ''
  const gone = expired.some(node => datesThisPosting({ ...node, postings }, heading, pageUrl))
  const date = gone || found === null || articleDays.size > 1 || rendered || siteHome(pageUrl) ? null : { ...(found as StructuredDay), postings }
  return { date, gone, hasExpiredPosting: expired.length > 0,
    sole: postings === 1 ? { employer, title: postingTitle, description: postingText, url: postingUrl } : null }
}
// Whether a typed node's own url names the page being read: same host, same path (a trailing slash and a query or fragment do not matter).
function namesThisPage(url: string | null, pageUrl: URL | null): boolean {
  if (!url || !pageUrl) return false
  try {
    const a = new URL(url, pageUrl)
    if (a.hostname.replace(/^www\./, '') !== pageUrl.hostname.replace(/^www\./, '')) return false
    if (a.pathname.replace(/\/+$/, '') !== pageUrl.pathname.replace(/\/+$/, '')) return false
    // A posting whose identity is in the query (?posting=this vs ?posting=other) is a different page from a related one on the same path.
    // Only when BOTH sides carry a query must it match, so a tracking parameter on one side still names the same page.
    return !a.search || !pageUrl.search || a.search === pageUrl.search
  } catch { return false }
}
// A page can carry another posting's markup (a careers index, a related-jobs rail): a JobPosting node dates this lead when it names this
// page - that is this posting whatever else the page carries - or, failing that, when it is the page's only posting and states a title
// the page's own text prints. Anything else is not this posting's day.
export function datesThisPosting(n: PostingIdentity, pageText: string, u: URL | null): boolean {
  const names = n.names_page || namesThisPage(n.url, u)
  if (!names && ((n.url && u) || n.postings !== 1)) return false
  const title = (n.title ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
  const printed = !!title && pageText.toLowerCase().replace(/\s+/g, ' ').includes(title)
  // One posting on the page: either fact places it. A careers page that also carries a related-jobs rail: the node must both name this
  // page and print the title the page shows, so a rail node (another url, another title) never dates this lead.
  return n.postings === 1 ? names || printed : names && printed
}
// #2608 (a live search for funded software companies that are hiring): a posting is often cited by a sentence of its own
// description ("You'll work with our sales team ..."), which names no title and no hiring verb, so the posting's day was
// dropped as the day of a boilerplate claim. A quoted line of THIS posting's own text (its board record, or the description of the
// page's sole JobPosting) belongs to the posting: the claim becomes the posting, and the posting's day dates it. A line that names a
// day or a year may be about another event (a funding round, a founding), and keeps its own claim and no day.
const ownPostingLine = (quote: string | null, postingText: string): boolean =>
  !!quote && quoteOnPage(quote, postingText) && !dateMentions(quote).length && !eventYears(quote).length
// The claim is the quoted line itself (the research path states it so), not a claim of its own that the line is cited for.
const quotedClaim = (c: Pick<DiscoveredLead, 'signal' | 'evidence_quote'>): boolean =>
  !!c.evidence_quote && c.signal.replace(/\s+/g, ' ').trim() === c.evidence_quote.replace(/\s+/g, ' ').trim()
// A board record's own text, as the board's posting page shows it: its header, then its description (Greenhouse sends escaped HTML).
const recordText = (r: AtsRecord): string => `${r.header || r.title}\n${r.html ? text(entities(r.description)) : r.description}`
export function embeddedDay(html: string, now: Date, hiringOnly = false, readAt: number | null = null): string | null {
  const posted = [...html.matchAll(/"datePosted"\s*:\s*"(\d{4}-\d{2}-\d{2}[^"]{0,40})"/g)].map(m => m[1])
  if (posted.some(raw => readStamp(raw, readAt === null ? [now.getTime()] : [now.getTime(), readAt]))) return null
  const postingDays = new Set(posted.map(raw => raw.slice(0, 10)))
  if (postingDays.size > 1) return null
  if (postingDays.size) {
    const [posted] = postingDays
    const day = validDay(Date.parse(`${posted}T00:00:00Z`), now)
    return day === posted ? day : null
  }
  // #2004: a hiring signal is dated by JobPosting.datePosted only; Article.datePublished is a publication stamp that
  // cannot date a posting. The bare/meta fallbacks and typed Article days apply only when !hiringOnly.
  if (hiringOnly) return null
  // Prefer a typed Article-like JSON-LD node; retain the legacy bare datePublished fallback for non-hiring pages.
  const publishedDays: string[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return }
    if (!value || typeof value !== 'object') return
    const o = value as Record<string, unknown>
    const types = Array.isArray(o['@type']) ? o['@type'] : [o['@type']]
    if (types.some(type => typeof type === 'string' && /^(?:Article|NewsArticle|BlogPosting|WebPage)$/i.test(type)) && typeof o.datePublished === 'string') publishedDays.push(o.datePublished.slice(0, 10))
    if (o['@graph']) visit(o['@graph'])
  }
  for (const block of jsonLdBodies(html)) {
    try { visit(JSON.parse(block)) } catch { /* malformed structured data is not date evidence */ }
  }
  const typed = publishedDays.find(day => /^\d{4}-\d{2}-\d{2}$/.test(day))
  const bare = !typed ? /"datePublished"\s*:\s*"(\d{4}-\d{2}-\d{2})/.exec(html)?.[1] : null
  const meta = /<meta[^>]+(?:property|name)=["'](?:article:published_time|datePublished)["'][^>]+content=["'](\d{4}-\d{2}-\d{2})/i.exec(html)?.[1] ?? null
  const day = typed ?? bare ?? meta
  if (!day) return null
  const t = Date.parse(`${day}T00:00:00Z`)
  return Number.isFinite(t) && t <= now.getTime() + 86_400_000 && now.getTime() - t <= reasonLimitDays() * 86_400_000 ? day : null
}
// A posting on Greenhouse, Lever or Ashby prints no date in its page. The board publishes the same posting as a record that carries
// the day it was first published; that record is the proof page's own data, read from the board itself (no third party). Staging
// 2026-11-23: every hiring lead on these boards came back undated.
function validDay(t: number, now: Date): string | null {
  if (!Number.isFinite(t)) return null
  const age = Math.floor(now.getTime() / 86_400_000) - Math.floor(t / 86_400_000)
  return age < 0 || age > reasonLimitDays() ? null : new Date(t).toISOString().slice(0, 10)
}
export function postingRecord(u: URL): { url: string; day: (j: unknown) => unknown } | null {
  const h = u.hostname.toLowerCase(), seg = u.pathname.split('/').filter(Boolean)
  const obj = (j: unknown) => (j && typeof j === 'object' ? j as Record<string, unknown> : {})
  if (/(^|\.)greenhouse\.io$/.test(h) && seg.length >= 3 && seg[1] === 'jobs' && /^\d+$/.test(seg[2]))
    return { url: `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(seg[0])}/jobs/${seg[2]}`, day: j => obj(j).first_published }
  if (/^jobs\.(?:eu\.)?lever\.co$/.test(h) && seg.length >= 2 && /^[0-9a-f-]{36}$/i.test(seg[1]))
    return { url: `${h === 'jobs.eu.lever.co' ? 'https://api.eu.lever.co/v0/postings/' : 'https://api.lever.co/v0/postings/'}${encodeURIComponent(seg[0])}/${seg[1]}`, day: j => obj(j).createdAt }
  if (h === 'jobs.ashbyhq.com' && seg.length >= 2 && /^[0-9a-f-]{36}$/i.test(seg[1]))
    return { url: `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(seg[0])}`, day: j => { const jobs = obj(j).jobs; const hit = Array.isArray(jobs) ? jobs.find(x => obj(x).id === seg[1] || String(obj(x).jobUrl ?? '').includes(seg[1])) : null; return obj(hit).publishedAt } }
  return null
}
// The named person's own LinkedIn profile, when the proof page links it (Quest, staging rerun 2026-11-23: a job posting linked the
// poster's profile and the lead had none). A link counts when it is a person's profile (/in/<name>) and its link text, or the profile
// address itself, carries the person's first and last name. Two different matching profiles give none: the page does not say which.
const personParts = (n: string): string[] => n.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\b(?:dr|mr|mrs|ms|prof)\.?\s/g, ' ').match(/[a-z]{2,}/g) ?? []
export function profileOnPage(html: string, person: string): string | null {
  const who = personParts(person)
  if (who.length < 2) return null
  const first = who[0], last = who[who.length - 1], found = new Map<string, string>()
  for (const m of html.matchAll(/<a\b[^>]*\bhref=["'](https?:\/\/(?:[a-z0-9-]+\.)?linkedin\.com\/in\/([^"'/?#\s]{2,})\/?(?:[?#][^"']*)?)["'][^>]*>([\s\S]{0,300}?)<\/a>/gi)) {
    let slug = m[2]; try { slug = decodeURIComponent(slug) } catch { /* as written */ }
    const label = personParts(stripHtml(m[3])), inSlug = personParts(slug.replace(/[-_.]/g, ' '))
    const names = (parts: string[]) => parts.includes(first) && parts.includes(last)
    if (names(label) || names(inSlug)) found.set(slug.toLowerCase(), `https://www.linkedin.com/in/${m[2]}`)
  }
  return found.size === 1 ? [...found.values()][0] : null
}
// What the proof page itself adds to a confirmed lead: a date (the job board's own record of the posting, else the page's structured
// data) when the run and the page text gave none, and the named person's LinkedIn profile when the page links it. `html` is dazl's raw
// read when it has one; otherwise the page is fetched once, and only when something is still missing.
async function fromPage(c: CheckedLead, html: string | null, u: URL | null, fetchImpl: typeof fetch, timeoutMs: number, now: Date, readerRaw: string | null = null, readAt: number | null = null): Promise<CheckedLead> {
  if (c.proof !== 'confirmed') return c
  const needDate = c.date_source !== 'page', needProfile = !!c.person && !c.linkedin_url
  // a day read from the text (relative, or stated) still leaves the typed markup to read: it is the page's own statement, and only it
  // can be proof (#2004)
  // An uncertain date is decided on the text already read: it never starts a new read of the page for its markup.
  const noMarkupRead = c.date_certain === false && html === null
  let hiring = isDiscoveryHiringLead(c)
  if (!hiring && !needDate && !needProfile && (c.date_on_page || noMarkupRead)) return c
  const claim = [c.signal, c.evidence_quote ?? ''].join(' ')
  let out = c, fromBoard = false, otherPosting = false
  // A posting on Greenhouse, Lever, Workable, Ashby or BambooHR carries its day in the board's own API record, with the record's URL as
  // the source. That covers first_published, createdAt, published_on and the board listings; the page/JSON-LD path stays for
  // everything else.
  if (needDate && u) {
    const ats = await atsDate(u, fetchImpl, now, reasonLimitDays(), timeoutMs, hiring && c.quote_on_page && c.signal_seen ? claim : '', c.company,
      record => quotedClaim(c) && ownPostingLine(c.evidence_quote, recordText(record)))
    if (ats?.date) {
      // Some postings state the role as a bare title. When the entire
      // verified quote AND claim equal this exact board record's title,
      // describe what was posted. Keep the original citation verbatim.
      // Another event cannot borrow this wording; a line of this posting's own text describes the posting (ownPostingLine).
      const exactTitle = ats.title && c.signal.replace(/\s+/g, ' ').trim() === ats.title &&
        c.evidence_quote?.replace(/\s+/g, ' ').trim() === ats.title
      out = { ...out, signal: exactTitle || ats.quoted ? 'Job posting for ' + ats.title : c.signal,
        date: ats.date, date_source: 'page', ...(ats.title ? { date_proof: 'ats_structured' as const, date_record_url: ats.sourceUrl } : {}) }
      fromBoard = true
    }
  }
  let raw = html, removed = false, redirected = false
  const page = async (): Promise<string | null> => {
    if (raw !== null || removed || !u) return raw
    const r = await readProposedPage(u, fetchImpl, Math.min(timeoutMs, 8_000))
    if ('error' in r) removed = r.status === 404 || r.status === 410
    else if (movedHome(r.finalUrl, u)) removed = true
    else raw = r.html
    // A site that answered the run's reader can refuse this second request (999, 403) or answer it with an empty body: the reader's
    // copy of the same page's markup is then the page's own statement, read by the same rules. A page the site now says is gone (404,
    // 410, or a redirect to its home page) states nothing, and a later read in this check does not ask again.
    if (!removed && !raw) raw = readerRaw ?? raw
    return raw
  }
  // A reader's visible "Posted" line does not include JSON-LD deadlines.
  // Check the original URL once, without transferring a redirect's expiry.
  if (hiring && c.date_on_page && raw === null && u) {
    const read = await fetchPublicHtml(u.href, {
      fetchImpl: fetchImpl === fetch ? undefined : fetchImpl, followRedirects: false,
      timeoutMs: Math.min(timeoutMs, 3_000), maxBytes: 1_500_000,
    })
    if (!('error' in read)) raw = read.html
    else redirected = !!read.redirect
  }
  const needMarkupDate = !out.date_on_page && !fromBoard && !noMarkupRead
  const markup = needMarkupDate ? await page() : raw
  // A bare role on a detail page may have no hiring verb or recognizable
  // board path. Only the sole posting for this employer can date the exact
  // title printed as the main heading. Never borrow an article's byline.
  let metadata = markup && (needMarkupDate || hiring) ? structuredEvidence(markup, now, hiring, u, c.evidence_quote, readAt) : null
  // #2608: a day the page's text already printed on a bare vacancy title needs the same binding, or the title loses that day; the
  // posting must state that same day. A page the original URL redirected away from binds nothing, and when the original read got no
  // markup, the page's later read serves only this binding, so its expiry counts only for a posting it binds.
  const printedDay = !needMarkupDate && !fromBoard && hiring && out.date_on_page && !redirected ? out.date : null
  const bindMarkup = printedDay && !markup ? await page() : markup
  const bindMeta = bindMarkup === markup ? metadata : bindMarkup ? structuredEvidence(bindMarkup, now, hiring, u, c.evidence_quote, readAt) : null
  // A board URL already marks this as hiring, but a bare role title still needs to become an explicit
  // hiring claim before its posting day can qualify. Run the same exact-title binding in both cases (#2250).
  if ((needMarkupDate || printedDay) && bindMarkup && bindMeta?.sole && u && c.quote_on_page && c.signal_seen) {
    const norm = (s: string | null | undefined) => (s ?? '').normalize('NFC').trim().replace(/\s+/g,' ').toLowerCase()
    const title = norm(bindMeta.sole.title)
    const titled = !!title && norm(c.signal) === title && norm(c.evidence_quote) === title
    // A claim that already names hiring is dated by the posting as it stands; only a quoted line with no hiring verb needs the posting.
    const described = !titled && !!title && !discoveryHiringSignal(c.signal) && quotedClaim(c) &&
      ownPostingLine(c.evidence_quote, text(entities(bindMeta.sole.description ?? '')))
    if (titled || described) {
      const body = visibleHtml(bindMarkup)
      const headings = [...body.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
      // the employer is this company when it is the same name, a legal tail aside ("<Name> Inc." for "<Name>", #2608), never a longer one
      const employer = bindMeta.sole.employer ?? ''
      // One heading is the posting's title. Another heading is the site's own (a careers banner, #2004) only when the sole typed posting
      // names this very page as its url; otherwise it may be another opening's.
      const exact = headings.filter(h => norm(text(h[1])) === title).length === 1 && (headings.length === 1 || namesThisPage(bindMeta.sole.url, u)) &&
        !!norm(c.company) && (norm(employer) === norm(c.company) || sameCompanyName(c.company, employer))
      const posting = exact ? structuredEvidence(bindMarkup, now, true, u, null, readAt) : null
      // a printed day's lead keeps what its original read's markup already said when this binding fails
      if (needMarkupDate && titled) metadata = null
      if (posting?.gone || (posting?.date && datesThisPosting(posting.date, text(bindMarkup), u) &&
          (!c.signal_date || c.signal_date === posting.date.day) && (!printedDay || printedDay === posting.date.day))) {
        metadata = posting
        hiring = true
        out = { ...out, signal: 'Job posting for ' + (titled ? c.signal : (bindMeta.sole.title ?? '').replace(/\s+/g, ' ').trim()) }
      }
    }
  }
  // #2004: a company's own job page with no typed posting prints its role as its one heading and a single "Posted" day (judge reads
  // only one). A claim that is the page's title (the heading, or a document title opening with it), alone or followed at once by its
  // posted day, is the posting's own header, so the printed day is the posting's: the claim is restated as the posting. A line of the
  // page's boilerplate never is, and keeps no job day (#2250); nor does a header line that goes on to a year, which may be another
  // event's (a funding round, a founding).
  if (printedDay && bindMarkup && u && c.quote_on_page && c.signal_seen && quotedClaim(c) && !discoveryHiringSignal(c.signal) &&
      (!c.signal_date || c.signal_date === printedDay) && sameWebsite(c.domain, u.hostname) &&
      ![...jsonLdBodies(bindMarkup)].some(block => /JobPosting/.test(block))) {
    const headings = [...visibleHtml(bindMarkup).matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
    const heading = headings.length === 1 ? text(headings[0][1]).replace(/\s+/g, ' ').trim() : ''
    const quote = (c.evidence_quote ?? '').replace(/\s+/g, ' ').trim(), head = fold(heading), [day] = dateMentions(quote)
    const titles = head ? [head, fold(text(/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(bindMarkup)?.[1] ?? ''))].filter(t => t === head || t.startsWith(head + ' ')) : []
    // fold leaves only letters, digits and spaces, so a title is safe inside the pattern.
    const header = titles.includes(fold(quote)) || (!!day && !eventYears(quote.slice(day.end)).length &&
      titles.some(t => new RegExp(`^${t} (?:date )?posted(?: on)?$`, 'u').test(fold(quote.slice(0, day.index)))))
    if (header) out = { ...out, signal: 'Job posting for ' + heading }
  }
  if (metadata?.gone) return {
    ...c, proof: 'gone', quote_on_page: false, signal_seen: false, email: null, email_source_url: null,
    date: null, date_source: null, date_on_page: false, date_on_page_field: null, date_proof: null, date_record_url: null,
  }
  // The page's own typed markup names the day before any visible-date guess does (#2004): a date read from the text after this would
  // have to call itself printed, and a typed day is never printed.
  if (needMarkupDate) {
    const typed = metadata?.date
    // An uncertain date came off a listing, where the page's markup carries every item's node and the first is not this lead's: there
    // only a node that names this very page confirms the day (GetFoolish/dazl-qa#16 review).
    const relevant = typed && (!hiring || datesThisPosting(typed, text(markup!), u))
    otherPosting = !!metadata?.hasExpiredPosting || !!(hiring && typed && !relevant && (typed.title || typed.url || typed.postings > 1))
    const own = typed && relevant && (out.date_certain !== false || typed.names_page === true) ? typed : null
    // A recent publication may report an older event. Retain the event's
    // own timing even if its wording did not allow a precise day to bind.
    const statements = own && !hiring && markup ? quoteStatements(c.evidence_quote, text(markup)) : []
    const evidence = [c.evidence_quote, c.signal, ...statements].join(' ')
    const conflicts = own && !hiring && (
      (c.signal_date && c.signal_date !== own.day) ||
      dateMentions(evidence).some(m => m.day !== own.day) || namesOtherMonth(evidence, own.day) ||
      eventYears(evidence).some(year => year !== Number(own.day.slice(0, 4)))
    )
    if (own && !conflicts) out = { ...out, date: own.day, date_source: 'page', date_on_page: true, date_on_page_field: own.field, ...(out.date_certain === false ? { date_certain: undefined } : {}) }
  }
  if (!needDate && !needProfile) return out
  const stillDate = needDate && out.date_source !== 'page'
  if (!stillDate && !needProfile) return out
  raw = await page()
  if (!raw) return out
  if (stillDate) {
    // A careers page on the company's own domain names its posting record in its own markup (an embedded board); read that record first.
    // Only a hiring signal is dated this way, and only when the page prints that posting's title (careersAtsDate): a funding or expansion
    // page that happens to embed a vacancy never borrows the vacancy's day.
    const embedded = hiring ? await careersAtsDate(raw, u, fetchImpl, now, reasonLimitDays(), timeoutMs, claim) : null
    if (embedded) out = { ...out, date: embedded.date, date_source: 'page', date_proof: 'ats_structured', date_record_url: embedded.sourceUrl }
    else if (hiring && !otherPosting && !siteHome(u)) {
      // Preserve the single bare posting date on job pages. Never let the
      // legacy reader undo a rejected typed article or another job's date.
      const day = embeddedDay(raw, now, true, readAt)
      if (day) out = { ...out, date: day, date_source: 'page' }
    }
  }
  if (needProfile) { const profile = profileOnPage(raw, c.person!); if (profile) out = { ...out, linkedin_url: profile } }
  return out
}
export async function checkLead(lead: DiscoveredLead, seen: SeenPage[] = [], fetchImpl: typeof fetch = fetch, timeoutMs = 12_000, now: Date = new Date(), ask?: AskSignal): Promise<CheckedLead> {
  const checked = await readLead(lead, seen, fetchImpl, timeoutMs, now, ask)
  const dated = discoveryHiringDateProven(checked, reasonLimitDays(), now) ? checked : { ...checked, date: null, date_source: null, date_on_page: false, date_on_page_field: null, date_proof: null, date_record_url: null }
  // GetFoolish/dazl-qa#16: whatever dated the lead, a date older than the limit in force (or in the future) is not a reason to act now.
  // It leaves the lead the way a date that failed its check does, and the lead says so (reason_stale) instead of keeping it silently.
  const day = dated.date, age = reasonAgeDays(day, now)
  if (day === null || age === null) return dated
  if (!reasonStale(age, reasonLimitDays())) return { ...dated, reason_age_days: age }
  return { ...dated, date: null, date_source: null, date_on_page: false, date_on_page_field: null, date_proof: null, date_record_url: null, reason_age_days: age, reason_stale: true, reason_date: day }
}

// The reader's JSON-LD for a page, with the title and text it read, as markup fromPage reads like its own fetch of that page.
const escapeHtml = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
function readerMarkup(page: SeenPage): string | null {
  if (!page.structured?.length || movedHome(page.read_url, URL.parse(page.url))) return null
  return page.structured.map(block => `<script type="application/ld+json">${block}</script>`).join('\n') +
    `\n<title>${escapeHtml(page.title ?? '')}</title>\n<p>${escapeHtml(page.text ?? '')}</p>`
}
async function readLead(lead: DiscoveredLead, seen: SeenPage[], fetchImpl: typeof fetch, timeoutMs: number, now: Date, ask?: AskSignal): Promise<CheckedLead> {
  const key = pageKey(lead.evidence_url)
  const hit = seen.find(p => pageKey(p.url) === key) ?? null
  const u = publicUrl(lead.evidence_url)
  let reader: CheckedLead | null = null
  // 1. the text Claude's reader returned for this very page
  if (hit?.text) {
    lead = await checkEmailSource(lead, seen)
    reader = await settle(judge(lead, hit.text, 'reader', hit.page_age, now, hit.title), hit.text, ask)
    // A printed day is only a reason to fetch a missing quote. The full page must independently prove the event.
    if (!u || reader.proof !== 'confirmed' || reader.quote_on_page || reader.signal_seen || reader.proof_check ||
        reader.signal_by || reader.date_certain === false || reader.contradicted_conditions?.length || !dayOnPage(lead.signal_date, hit.text)) {
      return fromPage(reader, null, u, fetchImpl, timeoutMs, now, readerMarkup(hit), hit.read_at ?? null)
    }
  }
  // Never transfer proof from a redirect. Pin public DNS and bound this additional read.
  if (reader && u) {
    const page = await fetchPublicHtml(u.href, {
      fetchImpl: fetchImpl === fetch ? undefined : fetchImpl, followRedirects: false, timeoutMs, maxBytes: 1_500_000,
    })
    if ('error' in page) {
      if (page.status === 404 || page.status === 410) return { ...reader, proof: 'gone', proof_read_by: 'dazl', email: null, email_source_url: null }
      return reader
    }
    const body = text(page.html)
    const checked = await settle(judge(lead, body, 'dazl', hit?.page_age ?? null, now, htmlToText(page.html).title), body, ask)
    return fromPage(checked, page.html, u, fetchImpl, timeoutMs, now)
  }
  // 2. dazl's own read of the page
  let denied = false
  if (u) {
    try {
      const r = await readProposedPage(u, fetchImpl, timeoutMs)
      if (!('error' in r)) {
        const html = r.html, body = text(html)
        const { title, text: visible, lined, structured, heading_sections } = htmlToText(html, true)
        const emailPage = { url: r.finalUrl, title, page_age: null, text: visible, lined, structured_contacts: publicPeople(structured), ...(heading_sections ? { heading_sections } : {}) }
        lead = await checkEmailSource(lead, [...seen, emailPage])
        // A read that landed on the site's home page gives the page's own markup nothing to state (movedHome).
        return fromPage(await settle(judge(lead, body, 'dazl', hit?.page_age ?? null, now, title), body, ask), movedHome(r.finalUrl, u) ? '' : html, u, fetchImpl, timeoutMs, now)
      }
      denied = r.status === 401 || r.status === 403
      // dazl asked and the address is gone: a search result's title does not bring it back
      if (r.status === 404 || r.status === 410) return { ...lead, email: null, email_source_url: null, ...indexDate(hit?.page_age ?? null, now), proof: 'gone', proof_read_by: 'dazl', page_age: hit?.page_age ?? null, quote_on_page: false, signal_seen: false, claim_lacks: [], date_on_page: false }
    } catch { /* fall through to what the search results say */ }
  }
  const alternate = lead.alternate_evidence
  if (denied && alternate && publicUrl(alternate.url) && pageKey(alternate.url) !== key) {
    const read = seen.find(p => p.text && pageKey(p.url) === pageKey(alternate.url))
    if (read?.text) {
      const candidate = { ...lead, evidence_url: alternate.url, evidence_quote: alternate.quote, signal_date: alternate.date }
      const checked = await settle(judge(candidate, read.text, 'reader', read.page_age, now, read.title), read.text, ask)
      if (isShown(checked)) return checkEmailSource(checked, seen)
    }
  }
  // 3. nobody could read it: a search result of this run with the company in its title is a real page about that company
  lead = await checkEmailSource(lead, seen)
  const base = { ...lead, ...indexDate(hit?.page_age ?? null, now), proof_read_by: null, quote_on_page: false, date_on_page: false, page_age: hit?.page_age ?? null }
  // An unread search result supports the signal when its own title states the signal line.
  const listed = !!hit && companyOnPage(lead.company, hit.title ?? ''), title = listed ? hit!.title ?? '' : ''
  return { ...base, proof: listed ? 'listed' : 'unseen', signal_seen: false, claim_lacks: signalWordsIn(lead.signal, lead.company, title).missing }
}

export async function checkLeads(leads: DiscoveredLead[], seen: SeenPage[] = [], fetchImpl: typeof fetch = fetch, concurrency = 4, ask?: AskSignal): Promise<CheckedLead[]> {
  const out: CheckedLead[] = new Array(leads.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(concurrency, leads.length) }, async () => {
    for (let i = next++; i < leads.length; i = next++) out[i] = await checkLead(leads[i], seen, fetchImpl, undefined, undefined, ask)
  }))
  return out
}
