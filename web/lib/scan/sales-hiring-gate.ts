import { requestedHiringRoles, matchedHiringRole, roleNeedsSourceProof, roleSurfacePatterns, type RequestedHiringRole } from './hiring-role-match.ts'
// "Seed funding AND hiring sales": a request whose play needs an event beyond hiring plus sales / GTM hiring is not answered by the
// funding quote alone. After the contact crawl has bound each lead to its company domain, a verified lead keeps its place only when
//   (a) its own saved quote already names a sales / GTM hiring (the source says it), or
//   (b) a dated (inside the window, default 90 days) sales / GTM posting sits on a public Greenhouse / Lever / Ashby board bound to the
//       lead's own domain (lib/signals/ats-gtm.ts).
// Otherwise it moves to review with the distinct reason `no_sales_hiring_evidence` and says so on its card. This only ADDS a requirement:
// the quote, date, identity and place gates that put the lead there are not touched, and nothing here promotes a review row.
import type Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import { addEnrichment, audit } from '../connectors/store.ts'
import { atsGtmBoard, isGtmRole, postingEvidence, boardTitleAudit, boardCoverageRow, checkedAuditRows, checkedCoverageRow, fullListingAuditRows, fullListingCoverageRow, withRepostHistory, BOARD_LABEL } from '../signals/ats-gtm.ts'
import { careersSalesVacancy } from '../signals/careers-page.ts'
import { placeAgreement, eventPlaceOk } from './place-agreement.ts'
import { isCountryOrRegion } from './countries.ts'
import { releaseHeld } from './held-state.ts'
import { salesHiringRequired, salesGateOr } from './sales-hiring-required.ts'
import { eventMatchIndex, type Condition } from './targeting.ts'
const stageOf = (s: string | undefined): Stage => !s ? null : s === 'pre-seed' || s === 'seed' ? 'seed' : s as Stage
export { salesHiringRequired, salesGateOr }
import { norm, boardNamesCompany, companyKey, type Candidate } from './evidence.ts'
import type { Get } from '../connectors/sitecrawl.ts'
import { domainRelationship } from '../signals/domain-basis.ts'
import { needsEventBeyondHiring, showsEventBeyondHiring, mentionsFunding, signalsNotRequired, notRequiredLine } from '../search/page-class.ts'
import { parseWindowDays } from './window.ts'
import { WHY_MAX } from './score.ts'
// #1095 (review at 54953a0a): the vacancy is what the board's own record TITLES it ("Account Executive, MSP"), never what a sentence of the
// posting body says: a real posting's quotable sentences are company boilerplate, and a Sales Engineer posting can mention Account Executives.
// The requested title must be the vacancy itself, decided by the title's SHAPE (review at 910ebe60: no list of "other role" words):
//   - the role heads the title: before it only level or segment words ("Senior", "Enterprise", "SLED Senior", "Mid-Market") - anything
//     else before it ("Chief of Staff to the", "Sales Engineer for", "Team Lead,", "Future Opportunities -") makes the role a mention;
//   - after it: the end, a separator (, - ( / | :) or a level (I, II, III) - a word straight after it ("Account Executive Manager",
//     "... Talent Community", "... Internship", "... Program") is another title.
// It fails closed: a real variant outside this shape ("Enterprise Account Executive MSP, DACH") is held, never passed on a guess.
// A standing pool cannot be told from a segment by shape ("Account Executive – Sales Talent Pool: Register Your Interest" on a live
// board, review at b86f2172), so those are a short named list: a title naming one anywhere is held.
const STANDING_POOL = /\b(?:talent\s+(?:pool|community|network|pipeline)|register\s+your\s+interest|future\s+opportunit(?:y|ies)|general\s+(?:interest|application)|evergreen|intern(?:ship)?s?)\b/i
// #1185 (1,147 live account-executive titles, 111 Greenhouse boards): the segment words real boards put on the role are wider than the first
// list - Territory, Majors, Core, Hunter, Digital Native, Emerging, Startup, Federal / Public Sector, Large Enterprise - and a segment or a
// country can follow the role without a separator ("Account Executive Large Enterprise", "Enterprise Account Executive Mexico"). Still a
// closed list (an unlisted word before the role still holds the title): these are sales coverage words, none of them a title of its own.
const SEGMENT_WORDS = 'enterprise|strategic|commercial|corporate|mid[-\\s]?market|midmarket|smb|sme|named|majors?|key|global|regional|field|inside|outside|growth|new|business|territory|core|hunters?|digital|natives?|emerging|startups?|federal|public|sector|large|geo'
const SEGMENT = new RegExp(`^(?:${SEGMENT_WORDS})$`, 'i')
// before the role only: a level, a segment, or a word that qualifies the seller ("Sales Account Executive", "Specialist Account Executive",
// "SMB Customer Account Executive", "Flex Territory", "Bilingual Territory") - after the role these would read as another title, so they are not in SEGMENT
const LEVEL = new RegExp(`^(?:senior|sr\\.?|junior|jr\\.?|principal|staff|lead|founding|first|associate|flex|sales|specialist|customer|bilingual|${SEGMENT_WORDS}|[A-Z]{2,6})$`)
// the words main allowed before the role (before #1185): a title using only these keeps exactly main's reading of what follows the role
const BASE_LEVEL = /^(?:senior|sr\.?|junior|jr\.?|principal|staff|lead|founding|first|associate|enterprise|strategic|commercial|corporate|mid[-\s]?market|midmarket|smb|sme|named|major|key|global|regional|field|inside|outside|growth|new|business|[A-Z]{2,6})$/
const AFTER_ROLE = /^\s*(?:$|[,\-–—(/|:]|(?:I{1,3}|IV|V|[1-5])\s*(?:$|[,\-–—(/|:]))/
const SEGMENT_ROLE = /^\s*[,\-–—(/|:]\s*(?:team\s+)?(?:manager|lead|director|head|vp|recruiter|engineer|trainer|coordinator|assistant)s?\b/i
export function titleIsRole(title: string, roles: RequestedHiringRole[]): RequestedHiringRole | null {
  const m = matchedHiringRole(title, roles); if (!m) return null
  // #1121: the role may be written in another form ("Sales Development Representative" for a requested "SDR"): the earliest form found is the role
  let hit: RegExpExecArray | null = null
  for (const re of roleSurfacePatterns(m)) {
    const h = re.exec(title)
    if (h && (!hit || h.index < hit.index)) hit = h
  }
  if (!hit) return null
  if (STANDING_POOL.test(title)) return null
  // "Mid Market" is one level word written as two; a bracketed abbreviation straight after the role ("Commercial Account Executive
  // (CAE) Manager") is skipped, so the word after it is judged as coming straight after the role
  const before = title.slice(0, hit.index).trim().replace(/\bmid\s+market\b/gi, 'Mid-Market'), after = title.slice(hit.index + hit[0].length).replace(/^\s*\([A-Z]{2,6}\)/, '')
  // level words are matched whatever their case; a segment code (SLED, MSP, EMEA) only as written in capitals
  const words = before ? before.split(/\s+/) : []
  if (!words.every(w => LEVEL.test(w) || LEVEL.test(w.toLowerCase()))) return null
  // a title that is the role only through a word #1185 added before it is read strictly after a separator too (council review at 950f702)
  const widened = !words.every(w => BASE_LEVEL.test(w) || BASE_LEVEL.test(w.toLowerCase()))
  if (!afterRoleOk(after, widened)) return null
  return m
}
const SEP = /[,\-–—(/|:]/
// a place, read by the generic country / region reader (countries.ts: the ISO 3166 table and US / Canadian / UK regions), never a list
// written here: capitalised as a name, and three letters or more unless written as a two-capital code ("UK", "TX"; "Co" / "In" are words)
const isPlace = (t: string) => (t.length >= 3 ? /^[A-Z]/.test(t) : /^[A-Z]{2}$/.test(t)) && isCountryOrRegion(t)
// what follows the role: the end, a separator or a level as before; or, written straight after it with no separator, segment words and/or a
// country or region ("Mid Market - Spain", "Mexico", "Large Enterprise Public Sector", "UK/I"). Any other word there ("Manager",
// "Team", "Support Specialist", "Co-op") is another title and holds it. On that path, what follows the next separator may only be a level or a
// place ("Mid Market - Spain", "UK/I"): anything else ("Mexico - Chief of Staff", "Mexico, Sales Manager") is held (council review at ce42877).
// council review at 9b67ea4 / 950f702: when the title is the role only through a word #1185 added, no other title may follow a separator
// ("Sales Account Executive - Sales Manager", "Customer Account Executive / Customer Success Manager", "... / Solutions Consultant"). A part
// is another title when it has the job-ad heading's other-title shape, or when it ENDS in a person noun by its form (-er, -or, -ist, -ant,
// -ative, -utive, -ian, -yst, -tect: Manager, Administrator, Receptionist, Consultant, Representative) or lead / head / VP / staff / intern / rep / associate - judged by shape,
// not by a list of job titles. A part made only of level / segment words or a place (generic reader) is not a title ("Digital Native", "Spain").
function otherTitleAfter(after: string): boolean {
  return after.split(/[,\-–—(/|:)&+]/).map(x => x.trim()).some(p => {
    const w = p.split(/\s+/).filter(x => /\w/.test(x))
    if (!w.length) return false
    // the title noun, not a segment word or capitals code trailing it ("Receptionist Enterprise", "Receptionist MSP", "Financial Sector": council review at b2703b9 / b7cb313)
    const core = w.filter(x => !SEGMENT.test(x) && !/^[A-Z]{2,6}$/.test(x)), last = (core.length ? core : w)[(core.length ? core : w).length - 1].toLowerCase().replace(/[^a-z]/g, '').replace(/s$/, '')
    // another title first, before any place reading (council review at 3f7062d: "Sales Manager, TX"): the job-ad other-title shape, a last word
    // that is a title head by that same shape ("Customer Success Manager"), chief of staff, or a sales role of its own ("/ SDR")
    if (TITLE_SUFFIX.test(p) || TITLE_SUFFIX.test(last) || /^\s*chief\s+of\s+staff\b/i.test(p) || matchedHiringRole(p, GENERIC_GTM_ROLES)) return true
    // segment words or a capitals code ("Digital Native", "FSI") or a place by the generic reader are not a title. A city name the reader does
    // not know is judged like any other word: "Rochester, MN" is held, fail closed (council review at b2703b9: "Office Administrator, CA")
    if (w.every(x => SEGMENT.test(x) || /^[A-Z]{2,6}$/.test(x)) || isPlace(p)) return false
    return /(?:er|or|ist|ant|ative|utive|ian|yst|tect)$/.test(last) || /^(?:lead|head|vp|staff|intern|chief|rep|associate)$/.test(last)
  })
}
function afterRoleOk(after: string, widened: boolean): boolean {
  if (AFTER_ROLE.test(after)) return !SEGMENT_ROLE.test(after) && !(widened && otherTitleAfter(after))
  const a = after.replace(/\bmid[\s-]+market\b/gi, 'Midmarket')
  if (!/^\s/.test(a)) return false
  const cut = a.search(SEP), run = (cut < 0 ? a : a.slice(0, cut)).trim(), tail = cut < 0 ? '' : a.slice(cut).replace(/^[\s,\-–—(/|:]+/, '').replace(/\)\s*$/, '').trim()
  if (!run) return false
  const w = run.split(/\s+/)
  let k = 0; while (k < w.length && SEGMENT.test(w[k])) k++
  // the place may start at any point inside the segment words ("New York": "New" is also a segment word)
  let ok = k === w.length
  for (let j = 0; j <= k && !ok; j++) ok = isPlace(w.slice(j).join(' '))
  if (!ok) return false
  return !tail || /^(?:I{1,3}|IV|V|[1-5])$/.test(tail) || isPlace(tail)
}
// #1121 (dogfood, prod 03f0e8eb): the lead's OWN verified quote is the company's job ad naming the requested vacancy - "As a Sales Development
// Representative at Mercury, you'll be ...", "Founding Sales Development Representative (SDR) Chesky United States", "Sales Development
// Representative (SDR) New York City Full-Time On-Site About Clark". That is the company saying it is hiring for the role, yet no hiring
// verb is in it, so the clause reading (affirmativeSalesHiring) held all of them as no_sales_hiring_evidence. Only the ad's own opening
// title is read, by the same title shape as a board record (titleIsRole), and the quote must name the lead's company; a negated or past
// clause, or a title that is not the role's own shape, is not proof (fail closed). The caller checks the lead's own date.
// a word after the abbreviation that makes it another title, not the ad's place or terms
// review at f4c751e3 (Hermes F1): the suffix is judged as a whole title, so up to three modifier words ("Senior Manager", "Sr. Director", "Sales Manager")
// before the title word still make it another title; the place/terms after a real heading ("New York City Full-Time", "United States") do not match.
const TITLE_SUFFIX = /^\s*(?:[,\-–—/|:]\s*)?(?:(?:senior|sr\.?|junior|jr\.?|associate|assistant|principal|staff|chief|global|regional|area|deputy|executive|exec|sales|account|business|development|team|group|lead|interim|acting|founding|first)\s+){0,3}(?:manager|lead|leader|director|head|vp|supervisor|recruiter|engineer|trainer|coordinator|assistant|specialist|intern\w*|program\w*|apprentice\w*|trainee|co-?op|enablement|operations|talent|community|pool|pipeline|network)s?\b/i
const GENERIC_GTM_ROLES = requestedHiringRoles('hiring SDR or BDR or account executive or salesperson or sales manager or head of sales or business development manager')
export function jobAdQuoteRole(excerpt: string | null | undefined, company: string | null | undefined, roles: RequestedHiringRole[]): RequestedHiringRole | null {
  const first = (excerpt ?? '').split(/[.;!?\n\u2022|]/)[0].split(',')[0].trim().slice(0, 200)
  const key = norm(company ?? '').replace(/\b(?:inc|ltd|llc|limited|plc|corp|co|the|group)\b/g, ' ').replace(/\s+/g, ' ').trim()
  if (!first || key.length < 2) return null
  if (NEGATED.test(first) || PAST.test(first)) return null
  const t = first.replace(/^\s*as\s+an?\s+/i, '')
  const at = /\s+(?:at|@)\s+/i.exec(t)
  // a job ad's heading runs on into its place and terms ("... (SDR) New York City Full-Time"). The words after the bracketed abbreviation stay
  // part of the title (review at 541c6f4e): the whole heading is judged first; only when what follows the abbreviation is not another title
  // ("Manager", "Internship", "Talent Community" ...) is the heading read as ending at the abbreviation. Fails closed on a title-like suffix.
  const full = (at ? t.slice(0, at.index) : t).trim()
  const named = norm(at ? t.slice(at.index + at[0].length) : t)
  if (!new RegExp(`(?:^| )${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?: |$)`).test(named)) return null
  const rs = roles.length ? roles : GENERIC_GTM_ROLES
  // review at 06969a58 (Hermes F1): the whole-title path is held to the same suffix refusal as the truncated path ("(SDR) - Senior Manager")
  const whole = titleIsRole(full, rs)
  if (whole) return suffixAfterRole(full, whole) ? null : whole
  const ab = /^(.*?\([A-Z]{2,6}\))(.*)$/.exec(full)
  if (!ab || STANDING_POOL.test(ab[2]) || TITLE_SUFFIX.test(ab[2])) return null
  return titleIsRole(ab[1], rs)
}
// the words after the role's earliest surface form (and its bracketed abbreviation) read as another title ("- Senior Manager", "/ Sales Manager")
function suffixAfterRole(title: string, role: RequestedHiringRole): boolean {
  let hit: RegExpExecArray | null = null
  for (const re of roleSurfacePatterns(role)) {
    const h = re.exec(title)
    if (h && (!hit || h.index < hit.index)) hit = h
  }
  if (!hit) return true
  const after = title.slice(hit.index + hit[0].length).replace(/^\s*\([A-Z]{2,6}\)/, '')
  return STANDING_POOL.test(after) || TITLE_SUFFIX.test(after)
}
// one posting, whichever of its public URLs names it (boards. / job-boards.greenhouse.io, /application, a query string)
// The title on the board's own public API record for one posting (the record the verifier reads), or '' when it cannot be read.
async function boardRecordTitle(ref: { kind: 'ashby' | 'greenhouse' | 'lever'; org: string; id: string }, fetchImpl: typeof fetch): Promise<string> {
  const org = encodeURIComponent(ref.org), id = encodeURIComponent(ref.id)
  const url = ref.kind === 'greenhouse' ? `https://boards-api.greenhouse.io/v1/boards/${org}/jobs/${id}`
    : ref.kind === 'lever' ? `https://api.lever.co/v0/postings/${org}/${id}` : `https://api.ashbyhq.com/posting-api/job-board/${org}`
  try {
    const r = await fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': 'dazl/1.0' }, redirect: 'error', signal: AbortSignal.timeout(8_000) })
    if (!r.ok) return ''
    const j = await r.json() as { title?: unknown; text?: unknown; jobs?: { id?: unknown; title?: unknown }[] }
    const v = ref.kind === 'greenhouse' ? j.title : ref.kind === 'lever' ? j.text : j.jobs?.find(x => typeof x?.id === 'string' && x.id.toLowerCase() === ref.id)?.title
    return typeof v === 'string' ? v.slice(0, 200) : ''
  } catch { return '' }
}
export const postingKey = (url: string): string | null => { const r = atsPostingRef(url); return r ? `${r.kind}:${r.org.toLowerCase()}:${r.id}` : null }
import { atsPostingRef } from '../sources/ats-posting.ts'

export const NO_SALES_HIRING = 'no_sales_hiring_evidence'
export const NO_EVENT = 'no_event_evidence'
export const SALES_GATE_FAILED = 'sales_hiring_check_failed'
const MAX_BOARD_LOOKUPS = 20 // network lookups per run; a lead beyond it is NOT passed, it is held as unchecked
// docs/SPEC.md rule 3: the lookups are a setting (DAZL_BOARD_LOOKUPS, default MAX_BOARD_LOOKUPS); a lead past it is held and says it was not checked.
export const boardLookups = (env: Record<string, string | undefined> = process.env): number => { const raw = env.DAZL_BOARD_LOOKUPS; return raw !== undefined && /^\d{1,5}$/.test(raw.trim()) && Number(raw.trim()) > 0 ? Number(raw.trim()) : MAX_BOARD_LOOKUPS }

interface JobLike { id: string; user_id: string; query?: string | null; icp?: string | null; attempts?: number }

// The source quote itself says the company is hiring for a sales / GTM role.
// The saved quote / claim itself shows the event half (funding, an opening ...): a job ad alone does not show that a company raised money.
// When the request asks for FUNDING, only a funding mention counts (an office opening is not a raise); otherwise any event beyond hiring does.
// Event half. The sentence must be about THIS company (case-insensitive subject check), must affirm the event (not "did not raise", "plans to raise", "in talks"),
// and, when the request names a funding STAGE, must be that stage ("Series A" never answers a seed request, "seed" never a Series A request).
export type Stage = 'seed' | `series ${string}` | null
// #1201 (Refs #1095): the stage and the funding ask are REQUIREMENTS, so they are read from the user's own words only. The model's profile
// signals are matching / scoring vocabulary: a model "Series A" never overrides a user "Series B", and a seed signal the user never asked for
// adds no funding gate. `icp` stays in the signature so callers keep compiling; it is deliberately not read here.
export function requestedStage(query: string | null | undefined, _icp?: string | null): Stage {
  void _icp
  const t = query ?? ''
  const series = /\bseries\s+([a-e])\b/i.exec(t)
  if (/\bseed\b/i.test(t) && !series) return 'seed'
  return series ? `series ${series[1].toLowerCase()}` : /\bseed\b/i.test(t) ? 'seed' : null
}
const RAISE_VERB = /\b(?:rais(?:ed|es)|clos(?:ed|es)|secur(?:ed|es)|announc(?:ed|es)|land(?:ed|s)|complet(?:ed|es)|bagg?(?:ed|s)|receiv(?:ed|es)|won|gets|got|backed|funded|seed-funded|unveil(?:ed|s))\b/i
// "its first round of layoffs": a round of something that is not money is not a raise. A round of money ("round of seed funding", "round of
// SAFE notes", "round of seven figures") stays.
const ROUND_OF_OTHER = /\brounds?\s+of\s+(?!(?:[\p{L}-]+\s+)?(?:funding|financing|investments?|capital|fundrais\w*|(?:pre-?)?seed|series|equity|debt|money|cash|notes?|safes?|convertibles?|shares|stock|figures)\b)(?=\p{L})[\p{L}-]+/giu
// "a $2M investment in its new factory", "an investment in Tarnavip": money the company puts into something. The object ends before a word
// that starts another phrase ("... in Orbelwick from Tarnavip", "... in a deal led by Tarnavip").
const INVESTMENT_OBJECT = /(?:\p{Sc}\s*)?(?:\d[\d,.]*\s*(?:[kmb]n?|thousand|million|billion)?\s+)?(?:[\p{L}-]+\s+){0,2}?\binvestments?\s+(?:in(?:to)?|at)\s+((?:(?!\s(?:and|or|but|to|after|before|while|from|led|as|which|that)\b)[^,;:()])*)/giu
const MONEY_TERMS = /\b(?:rounds?|(?:pre-?)?seed|series\s+[a-z]|funding|financing|raise|fundraise|company|startup|business|deal|exchange|valuation|stake|equity|tranche)\b/i
// Money in, not money out: an object that names a round, a deal, a valuation or a stake, a date or the lead itself ("at a $30M valuation",
// "in exchange for a stake", "in January", "in Orbelwick from Tarnavip") keeps the investment; a thing ("its new factory") or another
// company ("Tarnavip") is where the company put its money.
// "secured a $5M investment in its platform": a received investment in the company's own work is money it raised; "announced" or
// "completed" one in its new plant is money it spends, and so is one it "secured approval for".
const RECEIVED = /\b(?:secur(?:ed|es)|receiv(?:ed|es)|land(?:ed|s)|attract(?:ed|s)|bagg?(?:ed|s)|got|gets|won|wins)\s+(?:(?!(?:for|of|to|from|on|in|with|at|by|about)\s)[^\s,;]+\s+){0,3}$/i
function investsOut(object: string, company: string | null | undefined, received = false): boolean {
  const name = /^(?:(?:the|an?)\s+)?(\p{Lu}[\p{L}\d&.'’-]*(?:\s+\p{Lu}[\p{L}\d&.'’-]*)*)/u.exec(object)?.[1]
  // "in a Tarnavip round" is another company's round; "in the Tarnavip-led round" names who led the lead's round.
  if (name && !/-led$/i.test(name)) return namesLead(name, company) === false
  if (MONEY_TERMS.test(object.split(/\s+/).slice(0, 5).join(' '))) return false
  return /^(?:its|their|our|his|her|a|an|the|new)\s/i.test(object) && !(received && /^(?:its|their|our)\s/i.test(object))
}
// Money in the claim itself: an amount ("$5M", "ten million", "an undisclosed amount"), or a word for raised money. A raise verb or an
// investor alone ("raised prices", "won an investor award") is not.
const NAMES_MONEY = /(?:\p{Sc}\s*\d|\b\d[\d,.]*\s*(?:[kmb]n?)\b|\b(?:an?\s+(?:[\p{L}-]+\s+)?|undisclosed\s+)(?:amount|sum)\b(?!\s+of\b)|\b(?:thousand|million|billion|mln|bln|mio|crores?|lakhs?|funding|financing|fundrais\w*|capital|investments?|rounds?|(?:pre-?)?seed|series\s+[a-z]|valuation|money|funds?|funded\s+by)\b|\b(?:a|an|its|their|our|the|this)\s+(?:[\p{L}-]+\s+)?raise\b)/iu
// "$20 a month", "$2 per unit", "its price to $240": a price, not money raised. "$5M a year ago" is still an amount.
const PRICE = /\bprices?\s+(?:to|by)\s+\p{Sc}\s*\d[\d,.]*|\p{Sc}\s*\d[\d,.]*\s*(?:[kmb]n?\b)?\s*(?:a|an|per|\/)\s*(?:month|week|day|hour|year|unit|seat|user|licen[cs]e|item|ticket|head)\b(?!\s+(?:ago|earlier|later|before|after))/giu
const raisesMoney = (text: string, company: string | null | undefined): boolean =>
  NAMES_MONEY.test(text.replace(PRICE, ' ').replace(ROUND_OF_OTHER, ' ').replace(INVESTMENT_OBJECT, (m, object: string, at: number, all: string) => investsOut(object, company, RECEIVED.test(all.slice(0, at))) ? ' ' : m))
const FUNDING_NEG = /\b(?:not|no|never|didn'?t|hasn'?t|haven'?t|wasn'?t|without|failed\s+to|unable\s+to|yet\s+to|den(?:y|ies|ied)|reject\w*|refut\w+|cancel\w*|withdr\w+|collaps\w+|fell\s+through|ruled?\s+out|untrue|false)\b/i
const FUNDING_HYPO = /\b(?:(?:plans?|planned|planning|intends?|intending|intentions?|aims?|aiming|proposes?|proposed|considering|exploring|mulling|weighing|preparing|prepares?|prepared)\s+(?:for\s+|to\s+|of\s+|on\s+)?(?:(?:a|an|its|the|new|first|another|additional)\s+)*(?:\S+\s+){0,4}?(?:raise|raising|close|closing|secure|securing|round|seed|series|funding|financing|fundrais\w+|investment)|(?:to|will|shall|would|set\s+to|about\s+to|poised\s+to|slated\s+to|due\s+to|preparing\s+to|expected\s+to|likely\s+to|ready\s+to|going\s+to)\s+(?:raise|close|secure|announce|complete|finali[sz]e|land)|raising|closing|securing|finali[sz]\w+|negotiat\w+|pursuing|targeting|nearing|ongoing|in\s+the\s+process|open\s+round|if|unless|would|could|may|might|plans?\s+to|planning\s+to|hopes?\s+to|aims?\s+to|intends?\s+to|looking\s+to|seeking\s+to|in\s+talks|expects?\s+to|expected\s+to|reportedly|rumou?r\w*|allegedly)\b/i
const ANNOUNCEMENT_INTRO = /^(?:(.+?)(?:\s+(?:am|is|are)|['’](?:m|s|re))\s+)?(?:pleased|proud|excited|delighted|thrilled|happy)\s+to\s+announce\s+/i
const ANNOUNCED_ROUND = /^(?:([\p{L}\d][\p{L}\d& -]*?)['’]s\s+|(?:our|my|its|their|the|an?)\s+)?(?:\p{Sc}\s*\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:[kmb]|thousand|million|billion))?\s+)?(?:(?:pre-?seed|seed|series\s+[a-e])(?:\s+(?:funding|financing))?(?:\s+round)?|(?:funding|financing)\s+round)\b/iu
const ROUND_END = /^(?:\s+(?:(?:has(?:\s+been)?|was)\s+)?(?:closed|completed)\b)?(?:,?\s+(?:co-led|led|backed)\s+by\s+[^,()"”]+)?(?:,?\s+with\s+participation\s+from\s+[^,()"”]+)?\s*["”]?$/i
const NONASSERTIVE_ANNOUNCEMENT = /\b(?:when|once|until|whether|will|shall)\b/i
const CONDITIONAL_ROUND = /\b(?:pending|awaiting|until|contingent\s+(?:on|upon)|subject\s+to|open(?:s|ing)?\s+to\s+investors|opening\s+for\s+investment|upcoming|fundraising\s+target)\b/i
const ANNOUNCEMENT_DENIAL = /\b(?:cannot|(?:isn|aren|wasn|weren|won|doesn|don|can|hasn|haven|hadn|didn|couldn|wouldn|shouldn)['’]?t)\b/i
const FUTURE_ROUND_CREDIT = /\b(?:next\s+(?:week|month|quarter|year)|later|soon|expected|due|scheduled|planned|closes)\b/i
const ANNOUNCEMENT_TIME = /^(?:today|yesterday|(?:earlier\s+)?this\s+(?:morning|afternoon|evening|week|month|quarter|year))\b\s*,?\s*/i
const ANNOUNCEMENT_PRONOUN = /^(?:i|we|it|they)$/i
const RAISING_SUBJECT_END = /(?:['’](?:ve|s)|\s+(?:has|have|had|was|were|is|are|been|recently|just|already|now|also|still|successfully|officially|today|finally))+$/i
const ROUND_CONTEXT = /\b(?:funding|financing|funds|money|capital|investments?|deal|terms|round|series\s+[a-e]|seed|rais(?:e[sd]?|ing)|clos(?:e[sd]?|ing)|finali[sz]\w+|pending|approval|commitments?)\b/i
const ROUND_COMPLETION = /\b(?:clos(?:e[sd]?|ing)|finali[sz]\w+|(?:funding|financing|investment|round)\s+(?:is\s+)?(?:expected|due|scheduled|planned))\b/i
export function stageOk(clause: string, stage: Stage): boolean {
  if (!stage) return true
  const series = /\bseries\s+([a-z])\b|\b(?:growth|bridge)\s+(?:round|equity)\b/i.exec(clause)
  if (stage === 'seed') return /\b(?:pre-?)?seed\b/i.test(clause) && !series
  const letter = stage.slice(7)
  return new RegExp(`\\bseries\\s+${letter}\\b`, 'i').test(clause) && !/\bseed\b/i.test(clause)
}
function qualifiesAnnouncedRound(sentence: string): boolean {
  const text = sentence.replace(ANNOUNCEMENT_INTRO, '$1 ').trim()
  if (!ROUND_CONTEXT.test(text)) return false
  // Ignore what qualifies disclosure, use of proceeds or thanks, but still read any qualification of the round itself.
  const claim = text.replace(/^(?:(?:the|final)\s+)*closing\b/i, '')
    .replace(/\b(?:were|was|are|is)\s+not\s+disclosed\b/gi, '')
    .replace(/^(the|our|its|these)\s+(funding|financing|capital|funds|proceeds)\s+(?:may|could)\s+(?=(?:help|support|enable|allow|be\s+used)\b)/i, '$1 $2 ')
    // "The funding will not be used for acquisitions" says where the money goes, not that the round is unfinished.
    .replace(/^((?:the|our|its|their|these|this)\s+(?:funding|financing|capital|funds|proceeds|money)\s+(?:will|would|is|are)\s+)not\s+((?:be\s+|being\s+)?(?:used|spent|put|directed|allocated|applied)\b)/i, '$1$2')
    .replace(/^(?:we|i)\s+could(?:\s+not|n['’]t)\s+have\s+(?:(?:raised|closed|secured)\s+(?:(?:this|the|our)\s+(?:round|funding|financing)|it)|done\s+it)\s+without\b/i, '')
  return FUNDING_NEG.test(claim) || ANNOUNCEMENT_DENIAL.test(claim) || FUNDING_HYPO.test(claim) || CONDITIONAL_ROUND.test(claim)
    || (ROUND_COMPLETION.test(text) && FUTURE_ROUND_CREDIT.test(claim))
}
function affirmativeFundingAnnouncement(sentence: string, company: string | null | undefined, stage: Stage): boolean {
  const intro = ANNOUNCEMENT_INTRO.exec(sentence)
  if (!intro || FUNDING_NEG.test(sentence) || ANNOUNCEMENT_DENIAL.test(sentence) || !stageOk(sentence, stage)) return false
  const prefix = (intro[1] ?? '').trim()
  const unprefaced = prefix.replace(ANNOUNCEMENT_TIME, '').trim()
  const prefacedSpeaker = /,\s*(i|we)$/i.exec(unprefaced)
  // Attribution phrases can identify an investor or another company even before an explicit “we.”
  const speaker = prefacedSpeaker && !/\b(?:at|as|on\s+behalf\s+of)\s/i.test(unprefaced.slice(0, prefacedSpeaker.index)) ? prefacedSpeaker[1] : unprefaced
  const claim = sentence.slice(intro[0].length)
  if (!mentionsFunding(claim) || !raisesMoney(claim, company) || FUNDING_HYPO.test(`${prefix} ${claim}`) || NONASSERTIVE_ANNOUNCEMENT.test(prefix) || CONDITIONAL_ROUND.test(claim)) return false
  const leadKey = companyKey(company ?? '')
  const speakerIsOther = !!(leadKey && speaker && !ANNOUNCEMENT_PRONOUN.test(speaker) && companyKey(speaker) !== leadKey)
  const round = ANNOUNCED_ROUND.exec(claim)
  if (round) {
    const ending = claim.slice(round[0].length)
    if (/^(?:i|we)?$/i.test(speaker) && /^(?:its|their)\b/i.test(claim)) return false
    const ownerIsOther = round[1] ? !!leadKey && companyKey(round[1]) !== leadKey : speakerIsOther
    return !ownerIsOther && ROUND_END.test(ending) && !NONASSERTIVE_ANNOUNCEMENT.test(ending) && !FUTURE_ROUND_CREDIT.test(ending)
  }
  const statement = claim.replace(/^that\s+/i, '').replace(/,\s*(?:backed|(?:seed-)?funded)\s+by\s+[^,]+,/gi, ' ')
  const verb = RAISE_VERB.exec(statement); if (!verb) return false
  // Active backing and funding describe the investor, not the company that raised the round.
  if (/^(?:backed|(?:seed-)?funded)$/i.test(verb[0]) && !/^\s+by\b/i.test(statement.slice(verb.index + verb[0].length))) return false
  const subject = statement.slice(0, verb.index).trim().replace(RAISING_SUBJECT_END, '')
  if (!subject || NONASSERTIVE_ANNOUNCEMENT.test(subject)) return false
  // A subject that contains the lead's name can still be a different entity.
  return !leadKey || companyKey(subject) === leadKey || (!speakerIsOther && (ANNOUNCEMENT_PRONOUN.test(subject) || /^(?:the|our)\s+(?:company|startup)$/i.test(subject)))
}
// Which company raised the round depends on what the verb says about its subject. A raise verb ("raised", "closed") is said by the company
// that raised it. A reporting verb ("announced", "unveiled") is too, but only when its object is the round itself: a clause after it ("announced
// that Tarnavip raised") is read at that clause's own verb, and a round that only describes another noun ("its Series A fundraising target") is
// not a raise. Active backing ("Tarnavip backed Orbelwick in its Series A") is said by the investor; the company it backed raised the round.
// A round written as "<Name>'s Series A" belongs to that company, whoever is speaking.
const RAISE_VERBS = new RegExp(RAISE_VERB.source, 'gi')
const REPORTING_VERB = /^(?:announc|unveil)/i
const BACKING_VERB = /^(?:backed|funded|seed-funded)$/i
// "is backed", "a seed-funded startup", "funded by": the backed company is the subject, so it is read like a raise verb.
const BACKED_SUBJECT = /\b(?:am|is|are|was|were|be|been|being|a|an|the)\s+(?:\w+ly\s+)?$/i
// "Tarnavip-backed Orbelwick raised ...", "Tarnavip-owned Orbelwick": an investor or owner compound only describes the company after it, so
// the clause is read without it. The capitalised words in front are the rest of the investor's name ("Blue Harbor-backed"), never a stage,
// a preposition or a verb from a headline ("Orbelwick Closes Tarnavip-Backed ...").
const INVESTOR_COMPOUND = /(?<![\p{L}\d&.-])(?:(?!(?:Series|Seed|Pre-Seed|Round|Funding|Financing|From|By|With|And|In|Of|For|The|A|An|To|Led|(?:Rais|Clos|Secur|Land|Announc|Complet|Bag|Receiv|Unveil)\p{L}*|Wins|Won|Gets|Got)\s)\p{Lu}[\p{L}\d&.]*\s+){0,2}(?![Ss]eed-)[\p{L}\d&.]+-(?:[Bb]acked|[Ff]unded|[Oo]wned|[Ff]ounded|BACKED|FUNDED|OWNED|FOUNDED)\b/gu
const ROUND_HEAD = /\b(?:(?:pre-?)?seed|series\s+[a-z]|(?:growth|bridge)\s+(?:round|equity)|funding|financing|fundraise|investment|round|raise|capital)(?:\s+(?:funding|financing|fundraise|investment|round|raise|capital|extension|close))*\b/i
// What may follow the round when it heads the object: the end, punctuation, a word that starts a phrase about it ("led by", "to expand",
// "this week") or a verb that says it closed. Any other word makes the round describe that word ("Series A investor event") or says
// something else about it ("its Series A has begun"), and the reading fails closed.
const ROUND_TAIL = /^(?:\s*(?:$|[,.;:!?()"”–—])|\s+-\s|\s+(?:and|or|to|for|in|at|on|as|with|from|of|by|led|co-led|backed|funded|that|which|this|last|earlier|today|yesterday|after|following|bringing|taking|totall?ing|worth|valued|amid|during|since|through|via)\b|\s+(?:has|have|had|was|were|is|are)\s+(?:(?:now|been|already|officially|successfully|fully|also)\s+)*(?:closed|completed?|led|co-led|oversubscribed|backed|funded)\b)/i
const WEEKDAY = String.raw`(?:mon|tues|wednes|thurs|fri|satur|sun)day`
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`
const DATE_WORD = new RegExp(`^(?:${WEEKDAY}|${MONTH}|q[1-4])$`, 'i')
// "announced today", "announced Tuesday", "announced March 3", "announced in March": when the announcement was made, not part of what it says.
const REPORT_TIME = new RegExp(String.raw`^\s*,?\s*(?:today|yesterday|(?:earlier\s+)?this\s+(?:morning|afternoon|evening|week|month|quarter|year)|(?:on\s+)?${WEEKDAY}|(?:on\s+)?${MONTH}\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?|in\s+${MONTH}(?:\s+\d{4})?)\b\s*,?`, 'i')
const ROUND_OWNER = /((?:\p{Lu}[\p{L}\d&.-]*\s+){0,3}[\p{L}\d][\p{L}\d&.-]*)['’]s\s+(?:\p{Sc}?\s*\d[\d,.]*\s*(?:[kKmMbB][nN]?|[Tt]housand|[Mm]illion|[Bb]illion)?\s+)?(?=(?:[Pp]re-?[Ss]eed|[Ss]eed|SEED|[Ss]eries\s+[a-zA-Z]|SERIES\s+[A-Z]|[Ff]unding\s+[Rr]ound|[Ff]inancing\s+[Rr]ound)\b)/gu
const AMOUNT_WORD = /^(?:\p{Sc}?\d[\d,.]*(?:[kmb]n?)?|\p{Sc}|thousand|million|billion|crores?|lakhs?|usd|eur|gbp|cad|aud|rs\.?|dollars?|euros?|pounds?)$/iu
// Words that make the object a clause or another thing: a preposition, a conjunction, a pronoun or a verb before the round.
const NOT_IN_ROUND = /^(?:in|of|for|with|from|to|on|at|by|as|about|into|behind|after|and|or|that|which|who|it|we|they|i|he|she|has|have|had|is|are|was|were|be|been)$/i
// true: the lead itself (its full name, or the first words of it); false: another named company; null: a pronoun or a generic noun.
// Leading generic words ("Today", "The", "Yesterday") are not part of the name; any other word in front makes it another name ("Hyper Bloom"
// is not "Bloom").
function namesLead(text: string, company: string | null | undefined): boolean | null {
  const lead = companyKey(company ?? ''), words = companyKey(text).split(' ').filter(Boolean)
  if (!lead) return null
  // Each leading word is dropped only after the words so far failed to match, so a lead whose name starts with one ("May ...") still matches.
  for (;;) {
    const key = words.join(' ')
    if (!key) return null
    if (key === lead || lead.startsWith(`${key} `)) return true
    if (NOT_ENTITY.has(words[0]) || DATE_WORD.test(words[0]) || /^(?:yesterday|earlier|previously|lately|on)$/.test(words[0])) words.shift()
    // "London-based Orbelwick": a "-based" descriptor (split in two by companyKey) says where the company is, not who it is.
    else if (words[1] === 'based') words.splice(0, 2)
    else return false
  }
}
// "backed by Tarnavip Health" for the lead "Orbelwick Health": one shared word is not the lead; a run of capitalised words has to name it.
const namesLeadIn = (text: string, company: string | null | undefined) =>
  (text.match(/\p{Lu}[\p{L}\d&.'’]*(?:\s+\p{Lu}[\p{L}\d&.'’]*)*/gu) ?? []).some(run => namesLead(run, company) === true)
// A round described as not (yet) done.
const UNFINISHED = /^(?:potential|possible|prospective|proposed|planned|intended|anticipated|expected|forthcoming|upcoming|future|next|pending|failed|aborted|abandoned|stalled|delayed|postponed|cancell?ed|rumou?red|would-be|hoped-for|target(?:ed)?|goal|tentative|mooted)$/i
// The words before the round, read from the last item of a list ("a new office and a $10M Series A"). A name in front of the round is its
// owner ("the Tarnavip Series A", "its Tarnavip investment"); a possessive is ROUND_OWNER's, and a compound ("AI-focused") only describes
// the round. In a title-case headline every word is capitalised, so there only a name after "The" is read, and "The New Series A" fails closed.
// With an amount, only the words in front of it can name an owner ("the Orbelwick $10M Series A"); a capitalised word after it describes
// the round ("a $5M SAFE round", "a $5M Strategic investment"). A code just before the amount is its currency ("an INR 80 crore Series A").
const ownerWords = (object: string) => {
  const w = object.split(/\s+/), a = w.findIndex(x => /^\p{Sc}?\d|^\p{Sc}$/u.test(x))
  return a >= 0 ? w.slice(0, a).filter((x, k) => !(/^\p{Lu}{2,3}$/u.test(x) && k === a - 1)) : w
}
function roundObject(words: string, company?: string | null, headline = false): boolean {
  const last = words.split(/\s+and\s+|\s*,\s*/).pop() ?? ''
  const object = last.replace(/^\s*(?:the\s+)?(?:[\w-]+\s+){0,2}?(?:close|completion)\s+of\b/i, '').trim()
  const owner = headline ? /^[Tt]he\s+((?:\p{Lu}[\p{L}\d&.'’-]*\s*)+)/u.exec(object)?.[1]
    : ownerWords(object).filter(x => /^\p{Lu}[\p{L}&.]*$/u.test(x) && !AMOUNT_WORD.test(x)).join(' ')
  if (owner && namesLead(owner, company) === false) return false
  const w = object.split(/\s+/).filter(Boolean)
  return w.length <= 6 && !w.some(x => UNFINISHED.test(x)) && w.every((x, k) => AMOUNT_WORD.test(x) || /['’]s$/.test(x) || (/^(?:in|of)$/i.test(x) ? k > 0 && AMOUNT_WORD.test(w[k - 1]) : !NOT_IN_ROUND.test(x) && !RAISE_VERB.test(x)))
}
// "the $10M Series A of Tarnavip", "a Series A for Tarnavip": a name after the round is its owner.
const OWNER_AFTER = /^\s+(?:of|for)\s+(?:the\s+)?(\p{Lu}[\p{L}\d&.'’-]*(?:\s+\p{Lu}[\p{L}\d&.'’-]*){0,3})(?=\s*(?:$|[,.;:!?()"”]|\s(?:and|led|co-led|to|in|on|at|with|which|that|this|last)\b))/u
// "a Series A in the works", "its Series A, which remains open": the round is still being raised.
const STILL_OPEN = /^(?:\s+(?:in\s+the\s+works|in\s+progress|underway|(?:for\s+)?later\b|to\s+investors)|,?\s+(?:which|that)\s+(?:is\s+|remains\s+|stays\s+)?(?:still\s+)?(?:open|in\s+progress|underway|in\s+the\s+works))/i
function reportsRound(after: string, company: string | null | undefined, headline: boolean): boolean {
  const object = after.replace(REPORT_TIME, ' ')
  if (/^\s*that\b/i.test(object)) return false
  const head = ROUND_HEAD.exec(object)
  if (!head || !roundObject(object.slice(0, head.index), company, headline)) return false
  const tail = object.slice(head.index + head[0].length)
  if (STILL_OPEN.test(tail)) return false
  // "announced its investment in Tarnavip" or "in the Tarnavip Series A": the speaker is the investor.
  if (/invest/i.test(head[0]) && /^\s+in\s+(?!(?:its|their|our|his|her|my|new|future)\b)/i.test(tail)) return false
  const owner = OWNER_AFTER.exec(tail)
  return !(owner && namesLead(owner[1], company) === false) && ROUND_TAIL.test(tail)
}
function backedIsLead(after: string, company: string | null | undefined): boolean {
  const m = /^\s+([^,;:()]+?)(?:['’]s\s+|\s+in\s+)(.*)$/u.exec(after); if (!m) return false
  const head = ROUND_HEAD.exec(m[2])
  return !!head && roundObject(m[2].slice(0, head.index), company) && namesLead(m[1], company) === true
}
type FundingProof = 'raised' | 'announced' | null
// "The round is in progress", "the funding round is now open": a later sentence says the round is still being raised. The round is named
// with a determiner, so "its hiring round is open" is about something else.
const ROUND_STILL_OPEN = /\b(?:the|this|that|our|its|their)\s+(?:(?:funding|financing|series\s+[a-z]|(?:pre-?)?seed)\s+)?(?:round|raise|fundraise|funding|financing|series\s+[a-z])\s+(?:is|remains|stays)\s+(?:still\s+|now\s+)?(?:in\s+progress|underway|open|in\s+the\s+works)\b/i
const BACK_REFERENCE = /\b(?:it|(?:this|that|the)\s+(?:rounds?|funding|financing|raise|deal|investment|money|capital|close|closing)|(?:its|our|their)\s+(?:rounds?|raise|fundraise|financing))\b/i
// "the first close of its Series A", "the initial closing of": only part of the round has closed.
const FIRST_CLOSE = /\b(?:first|initial)\s+close\b/i
function fundingClauseProof(clause: string, company: string | null | undefined, stage: Stage): FundingProof {
  // "Tarnavip (an Orbelwick competitor) raised": an aside in brackets is read as the appositive it is.
  // "The Orbelwick-backed startup raised": an investor compound in front of the verb that names the lead makes it the backer.
  const verb = clause.search(RAISE_VERB)
  if ([...clause.matchAll(INVESTOR_COMPOUND)].some(m => m.index < verb && namesLeadIn(m[0], company))) return null
  const c = clause.replace(INVESTOR_COMPOUND, ' ').replace(/\s*\(((?:an?|the)\s[^()]*)\)/gi, ', $1,')
  if (!mentionsFunding(c) || !raisesMoney(c, company) || FUNDING_NEG.test(c) || FUNDING_HYPO.test(c) || FIRST_CLOSE.test(c) || !stageOk(c, stage)) return null
  let ownRound = false
  for (const o of c.matchAll(ROUND_OWNER)) { const lead = namesLead(o[1], company); if (lead === false) return null; ownRound ||= lead === true }
  return verbProof(c, company, ownRound, stage)
}
// "Orbelwick announced a partnership and raised ...": a verb joined to the reporting verb by "and" shares its subject. A bare name, a verb
// or "that" in between ("announced that Tarnavip expanded and raised") opens a reported clause, which keeps its own subject; a name after a
// preposition ("announced its investment in Tarnavip and raised") is only an object.
const JOINED_VERB = /^([^,;]*?),?\s+and\s+(?:(?:has|have|had|also|then|later|since|recently|just|now)\s+)*$/i
const NAMED_OBJECT = /\b(?:in|into|with|from|by|at|for|of|to|via|behind|alongside|about|on)\s+(?:\p{Lu}[\p{L}\d&.'’-]*\s*)+/gu
function sharesSpeaker(own: string): boolean {
  const m = JOINED_VERB.exec(own)
  return !!m && !/\b(?:that|which|who)\b/i.test(m[1]) && !m[1].replace(NAMED_OBJECT, ' ').split(/\s+/).some(w => (/^\p{Lu}/u.test(w) && !NOT_ENTITY.has(w.toLowerCase())) || /^[a-z]+ed$/i.test(w))
}
// "Orbelwick’s rival raised", "Orbelwick investor Tarnavip raised", "an investor in Orbelwick raised": the subject is another company described
// through the lead. The lead's own people and its own round ("Orbelwick’s founders", "Orbelwick’s latest round") are still the lead.
const ROUND_WORD = /^(?:rounds?|seed|series|funding|financing|raise|fundraise|investments?|capital|extension|[a-z])$/
const LEAD_PEOPLE = /^(?:board|founders?|cofounders?|ceo|cto|cfo|chief|officers?|executives?|head|president|spokesperson|management|leadership|staff|employees|team)$/
// The possessed phrase ends at "of", an auxiliary or a reporting verb ("Orbelwick’s seed round of $5M", "Orbelwick’s round was led by"),
// or at a verb taking an object ("Orbelwick’s board approved the round"); an adverb before the verb is dropped ("round officially closed").
const PHRASE_END = /^(?:of|is|are|was|were|has|have|had|been|will|said|says|told|tells)$/
const TRAILING_ADVERB = /^(?:now|officially|finally|successfully|fully|also|just|already|recently)$/
function describedThroughLead(subject: string, company: string | null | undefined): boolean {
  const own = ownWords(company), parts = subject.split(/([,;]|\b(?:and|while|which|who|as|that)\b)/i)
  // Appositives and verb phrases are left to subjectIsOther's walk; the nearest other segment is the subject.
  const seg = parts.filter((x, k) => k % 2 === 0 && wordsOf(x).length && !(/^[a-z]+ed$/.test(wordsOf(x)[0]) || (/^(?:a|an|the)$/.test(wordsOf(x)[0]) && parts[k - 1]?.trim() === ','))).pop()
  if (!own.size || !seg) return false
  const tokens = seg.trim().split(/\s+/), words = tokens.map(t => wordsOf(t).join(' '))
  return tokens.some((t, k) => {
    if (!own.has(words[k])) return false
    if (/['’]s$/.test(t)) {
      const rest = tokens.slice(k + 1), end = rest.findIndex((x, j) => PHRASE_END.test(x) || (/^[a-z]+ed$/.test(x) && /^(?:(?:the|an?|its|their|our|it)$|\p{Sc}|\d)/u.test(rest[j + 1] ?? '')))
      const phrase = end >= 0 ? rest.slice(0, end) : rest
      const held = wordsOf(phrase.join(' ')).filter(w => !/^\d/.test(w) && !own.has(w))
      while (held.length > 1 && TRAILING_ADVERB.test(held[held.length - 1])) held.pop()
      // The possessed noun is the phrase's last common noun or title ("board member Ama Quelle", "chief financial officer", "former CEO",
      // "SaaS rival Tarnavip"). Its current people are the lead ("Orbelwick’s board"); anything else is another company ("Orbelwick’s chief
      // competitor", "Orbelwick’s board member Tarnavip"), and so is a former officer ("Orbelwick’s former CEO raised $5M for his new startup").
      const noun = wordsOf(phrase.filter(x => /^(?:[a-z][\p{L}-]*|\p{Lu}{2,4})$/u.test(x)).join(' ')).pop() ?? ''
      return held.length > 0 && !(held.some(w => ROUND_WORD.test(w) && w.length > 1) && ROUND_WORD.test(held[held.length - 1]))
        && !(LEAD_PEOPLE.test(noun) && !held.some(w => /^(?:former|ex)$/.test(w)))
    }
    // "Orbelwick investor Tarnavip": a lowercase noun between the lead and another name. "Orbelwick on Tuesday", "Orbelwick in Harbourtown"
    // and "Orbelwick founder Ama Quelle" are the lead with a date, a place or its own people.
    const middle = wordsOf(tokens[k + 1] ?? '')
    if (/^[a-z][\p{L}-]*$/u.test(tokens[k + 1] ?? '') && /^\p{Lu}/u.test(tokens[k + 2] ?? '') && !NOT_ENTITY.has(words[k + 2]) && !own.has(words[k + 2])
      && !DATE_WORD.test(words[k + 2]) && !objectAfter(middle[0]) && !LEAD_PEOPLE.test(middle[middle.length - 1] ?? '')) return true
    return objectAfter(words[k - 1]) && !words.some((w, j) => own.has(w) && !objectAfter(words[j - 1]))
      && words.slice(0, k - 1).some(w => w && !NOT_ENTITY.has(w) && !/^\d/.test(w))
  })
}
// The first funding verb decides; a reporting verb that introduces a clause hands the decision to the clause's own verb.
function verbProof(c: string, company: string | null | undefined, ownRound: boolean, stage: Stage): FundingProof {
  let speaker: string | null = null, from = 0
  for (const v of c.matchAll(RAISE_VERBS)) {
    const own = c.slice(from, v.index), after = c.slice(v.index + v[0].length)
    // "Orbelwick announced that it has raised": a reported clause whose subject names no company is about the speaker.
    const subject: string = speaker !== null && (sharesSpeaker(own) || (!subjectIsOther(own, company) && !wordsOf(own).some(w => ownWords(company).has(w)))) ? speaker : own
    if (REPORTING_VERB.test(v[0])) {
      // "Orbelwick’s $5M seed round was announced (on Tuesday)": the passive puts the announced round in front of the verb.
      const passive = /^(.*?)\s+(?:was|were|(?:has|have|had)\s+been)\s+$/i.exec(own)
      if (passive && /^\s*(?:$|[,.;:!?])/.test(after.slice(REPORT_TIME.exec(after)?.[0].length ?? 0)) && reportsRound(` ${passive[1]}`, company, false)) return ownRound || !(subjectIsOther(subject, company) || describedThroughLead(subject, company)) ? 'announced' : null
      if (reportsRound(after, company, /^\p{Lu}/u.test(v[0]))) return ownRound || !(subjectIsOther(subject, company) || describedThroughLead(subject, company)) ? 'announced' : null
      speaker = subject; from = v.index + v[0].length + (REPORT_TIME.exec(after)?.[0].length ?? 0); continue
    }
    // "The startup, backed by Orbelwick, raised", "The startup is funded by Orbelwick": the lead is the backer.
    if (BACKING_VERB.test(v[0]) && /^\s+by\b/i.test(after) && namesLeadIn(after.split(/[,;]/)[0], company)) return null
    // "Backed by Tarnavip, Quillmoor raised ...": a passive opening names the backer; the subject comes after it.
    if (BACKING_VERB.test(v[0]) && /^\s+by\b/i.test(after) && !wordsOf(own).length) continue
    if (BACKING_VERB.test(v[0]) && !BACKED_SUBJECT.test(own) && !/^\s+by\b/i.test(after)) {
      if (backedIsLead(after, company)) return 'raised'
      // "Tarnavip, which backed Orbelwick, raised ...": the relative clause describes the subject; read the sentence without it, stage included.
      const rel = /,\s*(?:which|who)\s+(?:\w+\s+){0,2}$/i.exec(c.slice(0, v.index)), end = after.indexOf(',')
      // "The startup, which Orbelwick backed, raised ...": a relative clause that names the lead describes another company.
      return rel && end >= 0 && !wordsOf(rel[0]).some(w => ownWords(company).has(w)) ? fundingClauseProof(c.slice(0, rel.index) + after.slice(end + 1), company, stage) : null
    }
    return subjectIsOther(subject, company) || describedThroughLead(subject, company) ? null : 'raised'
  }
  return null
}
// "announced the closing of a $6M Series A": a closing that was announced is the completed round, unlike "is closing a round", which is still
// under way and is read as unfinished.
const ANNOUNCED_CLOSING = /\b((?:announc|unveil)\w*\s+(?:the\s+)?(?:(?:final|successful|first|initial)\s+)*)closing\s+of\b/gi
export const quoteShowsEvent = (excerpt: string | null, signal: string | null, fundingAsked = false, company?: string | null, stage: Stage = null): boolean => { void signal
  if (!fundingAsked) return clauses(excerpt ?? '').some(c => { const i = c.search(/\b(?:open|launch|expan|announc)/i); return showsEventBeyondHiring(c) && !subjectIsOther(c.slice(0, Math.max(0, i)), company) })
  const text = (excerpt ?? '').replace(ANNOUNCED_CLOSING, '$1close of')
  const parts = clauses(text), proofs = parts.map(c => fundingClauseProof(c, company, stage))
  if (proofs.includes('raised')) return true
  // Keep the entire announcement, including qualifications after “though” or “yet” and decimal amounts in the round.
  const sentences = text.split(/[;!?\n]+|(?<!\d)\.|\.(?!\d)/).map(s => s.trim()).filter(Boolean)
  const plain = parts.filter((_, k) => proofs[k] === 'announced')
  if (!plain.length && !sentences.some(s => affirmativeFundingAnnouncement(s, company, stage))) return false
  // An announcement does not say the round closed, however it is worded: a qualification about the round anywhere in the quote decides.
  const qualified = sentences.filter(s => qualifiesAnnouncedRound(s) || ROUND_STILL_OPEN.test(s))
  if (!qualified.length) return true
  if (!plain.length) return false
  // "Orbelwick announced its Series A. We plan to raise a Series B next year.": a plan that names only another stage and does not refer
  // back to the round is about another round. A denial, a condition or a closing still is about this one. Only the plain path, which read
  // no later sentence before, makes this exception; the "pleased to announce" path keeps its stricter reading.
  const round = stage ?? requestedStage(plain[0])
  const namesRound = round && new RegExp(round === 'seed' ? '\\b(?:pre-?)?seed\\b' : `\\bseries\\s+${round.slice(7)}\\b`, 'i')
  return !!namesRound && qualified.every(s => /\b(?:pre-?seed|seed|series\s+[a-z])\b/i.test(s) && !namesRound.test(s) && !BACK_REFERENCE.test(s)
    && FUNDING_HYPO.test(s) && !FUNDING_NEG.test(s) && !ANNOUNCEMENT_DENIAL.test(s) && !CONDITIONAL_ROUND.test(s) && !ROUND_COMPLETION.test(s))
}
export const requestAsksFunding = (query: string | null | undefined, _icp?: string | null): boolean => { void _icp; return mentionsFunding(query ?? '') } // #1201: the user's words only (see requestedStage)
// Affirmative hiring proof, not keyword co-occurrence. A CLAUSE (split on sentence ends and but / however / while / although / yet) must say the lead's OWN
// company is hiring, now, for a sales / GTM role:
//   - not negated or denied ("not hiring", "no plans to hire", "hiring freeze", "denies hiring", "rules out", "rejects reports of");
//   - not conditional, hypothetical, planned or hearsay ("only if", "once", "would", "may", "plans to", "will", "reportedly");
//   - not past ("was hiring", "previously", "hired");
//   - the sales noun must be the HEAD of the object ("hiring sales tax accountants" and "a sales operations accountant" are not sales roles);
//   - the subject must be the lead's company: another named company in front of the verb ("Separately, Othercorp is hiring sales staff") is not it.
// Anything this cannot read as plainly affirmative fails closed.
const NEGATED = /\b(?:not|no|never|none|nor|without|isn'?t|aren'?t|wasn'?t|won'?t|doesn'?t|don'?t|didn'?t|hasn'?t|haven'?t|can'?t|cannot|zero|freeze|frozen|paused?|halt(?:ed|s)?|suspend(?:ed|s)?|cancel(?:l?ed|s)?|rescind(?:ed|s)?|scrapp(?:ed|ing)|shelv(?:ed|ing)|delay(?:ed|ing)?|postpon(?:ed|ing)|abandon(?:ed|ing)|ruled?\s+out|rules?\s+out|stopped|stops?|layoffs?|laid\s+off|cut(?:ting|s)?|den(?:y|ies|ied|ying)|refut\w+|reject\w*|dismiss\w*|debunk\w*|disput\w+|disclaim\w*|untrue|false|incorrect|wrong|rumou?r\w*|reportedly|allegedly|supposedly|reports?\s+(?:of|that|say)|unconfirmed)\b/i
const HYPOTHETICAL = /\b(?:if|only\s+if|once|when|whenever|unless|until|provided|assuming|should|would|could|may|might|will|shall|plans?\s+to|planning\s+to|plan\s+is|intends?|intending|aims?\s+to|hopes?\s+to|expects?\s+to|expected\s+to|later\s+this|next\s+(?:year|quarter|month)|eventually|potentially|possibly|pending|depends?|subject\s+to|after\s+(?:the\s+)?(?:close|funding)|in\s+the\s+future)\b/i
const PAST = /\b(?:was|were|had|used\s+to|previously|formerly|last\s+(?:year|quarter|month)|no\s+longer|stopped|hired|recruited|added)\b/i
const HIRE_VERB = '(?:hir(?:e|es|ing)|recruit(?:s|ing)?|seek(?:s|ing)?|look(?:s|ing)\\s+(?:to\\s+hire|for)|add(?:s|ing)|building\\s+out)'
const FILLER = '(?:(?:a|an|our|its|their|the|first|new|senior|junior|founding|key|two|three|four|five|six|\\d+|more|several|some|additional|dedicated|experienced|full[-\\s]?time|remote|enterprise|inbound|outbound|lead|for|in|across|into|within|to\\s+the|to\\s+our|to\\s+build\\s+(?:out\\s+)?(?:our|its|the))\\s+){0,6}'
const GTM_OBJECT = '(?:head\\s+of\\s+(?:sales|growth|revenue)|account\\s+(?:executive|manager|director)s?|aes?|sdrs?|bdrs?|sales(?:\\s+(?:reps?|representatives?|people|persons?|staff|team|leaders?|managers?|directors?|engineers?|development\\s+reps?|hires?|professionals?|executives?|talent|roles?|positions?))?|business\\s+development(?:\\s+(?:reps?|representatives?|managers?|leads?))?|go[-\\s]to[-\\s]market|gtm|revenue\\s+(?:leaders?|team|roles?)|growth\\s+(?:leaders?|team|marketers?)|customer\\s+success(?:\\s+(?:managers?|reps?|team))?|solutions?\\s+(?:engineer|consultant)s?|vp\\s+(?:of\\s+)?sales|demand\\s+gen\\w*)'
// The object must END there (end of clause, punctuation, or a function word): "sales" followed by "tax accountants" / "operations accountant" is a modifier of another role.
const OBJECT_END = '(?=\\s*(?:$|[,:()-]|\\s(?:and|or|to|for|in|across|at|this|next|now|as|with|from|who|that|ahead|so|because|following|based|located|remote|globally|worldwide|today|currently)\\b))'
const HIRING_VERB_OBJECT = new RegExp(`\\b${HIRE_VERB}\\s+${FILLER}${GTM_OBJECT}${OBJECT_END}`, 'i')
const OPEN_ROLE = /\b(?:open|new|several|two|three|\d+)\s+(?:[a-z-]+\s+){0,3}(?:roles?|positions?|openings?|vacanc(?:y|ies))\b/i
const FIRST_HIRE = /\b(?:first|new|key)\s+(?:sales|ae|sdr|bdr|gtm|account\s+executive)\s+hire\b|\bjoin(?:ing)?\s+(?:our|the)\s+(?:sales(?:\s+development)?|gtm)\s+(?:team|organi[sz]ation|org)\b/i
const JOIN_OUR_SALES = /\b(?:to\s+)?join(?:ing)?\s+our\s+(?:sales(?:\s+development)?|gtm)\s+(?:team|organi[sz]ation|org)\b/i
// A point between two digits is a decimal ("$11.75M"), not the end of a clause.
const clauses = (t: string) => t.split(/(?:[;!?\n]|(?<!\d)\.|\.(?!\d))+|\s(?:but|however|while|although|though|yet)\s/i).map(x => x.trim()).filter(Boolean)
// Qodo on #1522 (1): an OR event branch is shown only when ONE clause shows the lead's own event with the requested event and object
// (affirmative, the lead as its subject): an expansion by the lead and a launch by another company in the same excerpt prove nothing.
export function eventBranchShown(event: string | undefined, object: string | undefined, excerpt: string, signal: string | null, company: string): boolean {
  return clauses(excerpt).some(k => { const i = eventMatchIndex(event, object, k); return i >= 0 && !subjectIsOther(k.slice(0, i), company) && quoteShowsEvent(k, signal, false, company) })
}
// The subject in front of a hiring / raising verb must be the lead (case-insensitive: "othercorp is hiring" is another company just like "Othercorp").
// The prefix is cut into segments at commas / "and" / "which" / "who" / "while" / "as"; the nearest segment that says anything is the subject segment. It is the
// lead's when it names the company (not as the object of a preposition: "Acme, which works with Brightloop, is hiring" is Acme) or says nothing but generic words
// (it, the startup, the London company, raised a seed round ...). Any other word in it is another company.
const NOT_ENTITY = new Set(['the', 'it', 'its', 'we', 'our', 'they', 'their', 'now', 'also', 'still', 'currently', 'and', 'then', 'today', 'us', 'saas', 'b2b', 'seed', 'series', 'startup', 'company', 'team', 'founder', 'founders', 'ceo', 'cto', 'cofounder', 'inc', 'ltd', 'llc', 'limited', 'plc', 'a', 'an', 'in', 'at', 'to', 'of', 'for', 'is', 'are', 'has', 'have', 'had', 'recently', 'just', 'actively', 'already', 'additionally', 'meanwhile', 'following', 'was', 'were', 'been', 'being', 'will', 'which', 'who', 'that', 'raised', 'raises', 'raising', 'announced', 'closed', 'secured', 'round', 'funding', 'million', 'pre', 'based', 'london-based', 'early-stage', 'young', 'growing', 'fast-growing', 'british', 'uk-based', 'this', 'month', 'week', 'year', 'separately', 'elsewhere', 'furthermore', 'however', 'but', 'sales', 'gtm', 'platform', 'software', 'firm', 'business', 'brand'])
const LOCATIVE = new Set(['in', 'across', 'throughout', 'around'])
const DESCRIBED = new Set(['company', 'startup', 'firm', 'business', 'agency', 'brand', 'team', 'group', 'platform', 'provider'])
const PREPOSITION = new Set(['with', 'from', 'by', 'at', 'for', 'of', 'to', 'via', 'behind', 'near', 'like', 'including', 'about', 'on', 'over', 'under', 'against'])
// A word after one of these is an object ("an investor in Orbelwick"), never the subject.
const objectAfter = (w: string | undefined): boolean => !!w && (PREPOSITION.has(w) || w === 'in' || w === 'into')
const wordsOf = (x: string) => x.toLowerCase().replace(/&/g, ' and ').replace(/['’]s\b/g, '').split(/[^a-z0-9]+/).filter(Boolean)
const ownWords = (company: string | null | undefined) => new Set(wordsOf(company ?? '').filter(w => !['inc', 'ltd', 'llc', 'limited', 'plc', 'the', 'co', 'corp', 'group'].includes(w)))
export function subjectIsOther(prefix: string, company: string | null | undefined): boolean {
  if (!company) return false
  const own = ownWords(company)
  if (own.size === 0) return false
  // alternating [segment, delimiter, segment, ...]; a relative pronoun (which / who / that) makes the nearest noun in front of it the subject ("partners with othercorp, which is hiring")
  const parts = prefix.split(/(,|;|\band\b|\bwhile\b|\bwhich\b|\bwho\b|\bas\b|\bthat\b)/i)
  // A segment of these words alone ("Orbelwick, the fund administrator, today announced") says nothing about who the subject is.
  const AUX = ['is', 'are', 'was', 'were', 'has', 'have', 'been', 'now', 'also', 'still', 'currently', 'actively', 'recently', 'just', 'already', 'today', 'yesterday']
  let throughLead = false
  for (let i = parts.length - 1; i >= 0; i -= 2) {
    const seg = wordsOf(parts[i])
    const sayings = seg.filter(w => !AUX.includes(w))
    if (sayings.length === 0) {
      const delim = (parts[i - 1] ?? '').trim().toLowerCase()
      if (delim === 'which' || delim === 'who' || delim === 'that') {
        const before = parts.slice(0, Math.max(0, i - 1)).filter((_, k) => k % 2 === 0).map(wordsOf).reverse().find(w => w.length > 0)
        const ante = before ? before[before.length - 1] : undefined
        if (ante === undefined) return false
        // "... in <place>, which is hiring": the word after a place preposition is where, not who (any place: no city list).
        if (before!.length >= 2 && LOCATIVE.has(before![before!.length - 2])) return false
        return !own.has(ante) && !NOT_ENTITY.has(ante) && !/^\d/.test(ante)
      }
      continue // only auxiliaries after and / a comma: the subject is carried from the earlier segment
    }
    // A segment with no subject of its own carries the earlier one: it starts with a past-tense verb ("... and raised a seed round") or is an appositive after a comma
    // ("Brightloop, a London B2B SaaS startup with 24 employees, raised ..."). Unless it names the company itself, the walk goes on to the segment in front of it.
    // The company named only as an object in it ("Tarnavip, an investor in Orbelwick, raised", "Tarnavip, which invested in Orbelwick, raised") is
    // not its subject either.
    // A relative clause with words of its own ("Tarnavip, which Orbelwick acquired, raised") describes the noun in front of it.
    const delimBefore = (parts[i - 1] ?? '').trim().toLowerCase()
    if (delimBefore === 'which' || delimBefore === 'who') { throughLead ||= seg.some(w => own.has(w)); continue }
    // In an appositive the company's name in front of another noun only describes that noun ("Tarnavip, an Orbelwick investor, raised").
    const appositive = ['a', 'an', 'the'].includes(seg[0]) && delimBefore === ','
    const modifies = (k: number) => { let j = k; while (j < seg.length && own.has(seg[j])) j++; return j < seg.length && !NOT_ENTITY.has(seg[j]) }
    const carries = !seg.some((w, k) => own.has(w) && !objectAfter(seg[k - 1]) && !(appositive && modifies(k))) && ((/^[a-z]+ed$/.test(seg[0])) || appositive)
    // "The startup, a portfolio company of Orbelwick, raised": once a segment named the lead only as an object, the subject in front of it is
    // another company, even a generic one.
    if (carries) { throughLead ||= seg.some(w => own.has(w)); continue }
    if (seg.some((w, k) => own.has(w) && !(k > 0 && PREPOSITION.has(seg[k - 1])))) return false
    if (throughLead) return true
    // "the <place or sector> company / startup / firm": the words between the article and the generic noun describe the lead (any place,
    // any trade - docs/SPEC.md: no city list), they do not name another company.
    if (['the', 'a', 'an'].includes(sayings[0]) && DESCRIBED.has(sayings[sayings.length - 1]) && sayings.length <= 6) return false
    return seg.filter(w => !(NOT_ENTITY.has(w) && !own.has(w)) && !/^\d/.test(w)).length > 0
  }
  return throughLead
}
export const affirmativeSalesHiring = (text: string | null, company?: string | null): boolean => clauses(text ?? '').some(c => {
  if (NEGATED.test(c) || HYPOTHETICAL.test(c) || PAST.test(c)) return false
  const m = HIRING_VERB_OBJECT.exec(c)
  if (m) return !/\bsalesforce\b|\bsales\s*tax\b/i.test(m[0]) && !subjectIsOther(c.slice(0, m.index), company)
  // A job ad's "to join our Sales Development organization": "our" is the ad's own employer, so the words before it are the
  // candidate profile ("driven professionals with ... sales instincts"), not another company as the subject (Skopenow, run 0dfeb60a).
  const j = JOIN_OUR_SALES.exec(c)
  if (j) { const pre = c.slice(0, j.index), v = [...pre.matchAll(/\b(?:look(?:s|ing)\s+for|seek(?:s|ing)|hir(?:es|ing)|recruit(?:s|ing))\b/gi)].pop(); return !subjectIsOther(pre.slice(0, v ? v.index : pre.length), company) }
  const o = OPEN_ROLE.exec(c) ?? FIRST_HIRE.exec(c)
  return !!o && isGtmRole(c) && !subjectIsOther(c.slice(0, o.index), company)
})
export const quoteNamesSalesHiring = (excerpt: string | null, signal: string | null, company?: string | null): boolean => { void signal; return affirmativeSalesHiring(excerpt, company) } // the VERIFIED quote only: the model's claim is not evidence

const whereOf = (icp: string | null | undefined): string[] => { try { const j = icp ? JSON.parse(icp) as { where?: unknown } : null; return Array.isArray(j?.where) ? j!.where.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [] } catch { return [] } }
export interface QuoteEvidence { url: string; excerpt: string; date: string | null; dateProof?: Candidate['event_date_proof']; board?: { company: string | null; slug: string | null; title: string | null } }
const labelOf = (host: string) => { const l = host.replace(/^www\./, '').split('.'); return (l.length >= 3 && /^(?:co|com|org|ac)$/.test(l[l.length - 2]) ? l[l.length - 3] : l[l.length - 2] ?? '').replace(/[^a-z0-9]/g, '') }
const registrable = (host: string) => { const l = host.replace(/^www\./, '').split('.'); return l.length >= 3 && /^(?:co|com|org|ac)$/.test(l[l.length - 2]) ? l.slice(-3).join('.') : l.slice(-2).join('.') }
// Evidence from ANOTHER candidate that shares only the lead's NAME is usable only when it is identity-compatible: a third-party page (news, a directory) can be
// about the company, but a page on a company-looking site of a DIFFERENT domain (brightloop.com for the brightloop.io lead, or any such site when the lead has no
// domain) is some other business with the same name.
export function evidenceCompatible(url: string, company: string, leadDomain: string | null): boolean {
  let host = ''; try { host = new URL(url).hostname.toLowerCase() } catch { return false }
  const lab = labelOf(host), key = company.toLowerCase().replace(/&/g, 'and').replace(/\b(inc|ltd|llc|limited|plc|corp|co|the)\b/g, '').replace(/[^a-z0-9]/g, '')
  const looksOwn = lab.length >= 4 && key.length >= 3 && (lab.includes(key) || key.includes(lab))
  if (!looksOwn) return true
  return !!leadDomain && registrable(host) === registrable(leadDomain.toLowerCase().replace(/^https?:\/\//, '').replace(/[/?#].*$/, ''))
}

// Place and (for evidence from another candidate) date of the event quote. The lead's own row was window-checked on its own date already; a joined quote is only usable with its own known date inside the window.
function eventQuoteUsable(q: QuoteEvidence, date: string | null, company: string, where: string[], windowDays: number, nowS: number, own: boolean): boolean {
  if (!eventPlaceOk(q.excerpt, where, company)) return false
  if (own) return true
  const t = date ? Date.parse(date) : NaN
  return Number.isFinite(t) && t <= (nowS + 86_400) * 1000 && nowS * 1000 - t <= windowDays * 86_400_000
}
// #876: a completed hire ("made its first sales hire", "hired", "appointed") is proof only when the clause is affirmative, about THIS company and
// not conditional. An open posting or "is hiring" never counts (NOT_DONE). Fail closed on anything ambiguous.
const HIRE_DONE = /\b(?:hired|appointed|named|joined|joins|welcomed|brought\s+on|onboarded)\b|\b(?:made|makes)\s+(?:(?:a|an|its|their|the)\s+)?(?:(?:first|founding|inaugural|new)\s+)?[a-z][a-z-]*\s+hires?\b/i
// Contracted negations ("hasn't made", "didn't hire", with a straight or curly apostrophe) end in n't, which the \b word list cannot see.
const NOT_DONE = /\b(?:not|no|never|yet\s+to|plans?\s+to|planning|will|would|could|may|might|seeking|looking\s+for|hiring|search(?:ing)?\s+for|reportedly|rumou?r\w*|if|whether|when|once|unless|should|after|until|assuming|cannot)\b|n['\u2019]t\b/i
export function quoteShowsCompletedHire(quote: string | null | undefined, company: string | null | undefined, roleWords: string[], first: boolean): boolean {
  // No split on "yet" here (the clause splitter elsewhere has it): "Pastco hasn't yet made its first sales hire" would leave a bare "made its first sales hire".
  return (typeof quote === 'string' ? quote : '').split(/[.;!?\n]+|\s(?:but|however|while|although|though)\s/i).map(x => x.trim()).filter(Boolean).some(k => {
    const m = HIRE_DONE.exec(k)
    if (!m || NOT_DONE.test(k)) return false
    if (!roleWords.every(w => new RegExp(`\\b${w}`, 'i').test(k))) return false
    if (first && !/\b(?:first|founding|inaugural)\b/i.test(k)) return false
    // Subject binding: another company in front of the verb is not this lead's hire. The one exception is a person joining THIS company, named right
    // after the verb ("Jane joined Pastco as head of sales"). "Otherco hired Pastco's former rep" names Pastco only as an object, so it never counts.
    const own = (company ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 2 && !['inc', 'ltd', 'llc', 'the', 'corp', 'group', 'limited'].includes(w))
    const next = /^\s*(?:the\s+)?([a-z0-9]+)/.exec(k.slice(m.index + m[0].length).toLowerCase())?.[1]
    return !subjectIsOther(k.slice(0, m.index), company) || (/^join/i.test(m[0]) && !!next && own.includes(next))
  })
}
// The roles the gate reads postings for: the request's own titles plus each "new <role>" branch of the plan (salesGateOr), deduplicated.
// Discovery orders its read slots by the same list and matcher (matchedHiringRole), so a slot never goes to a role the gate would not count.
export function requestedGateRoles(query: string | null | undefined, icp: string | null | undefined): RequestedHiringRole[] {
  const roles = requestedHiringRoles(query, icp).filter(roleNeedsSourceProof)
  for (const c of salesGateOr(query, icp)?.newRoles ?? []) for (const r of requestedHiringRoles(`hiring ${c.role ?? ''}`, null).filter(roleNeedsSourceProof)) {
    if (!roles.some(x => x.normalized === r.normalized)) roles.push(r)
  }
  return roles
}
export async function applySalesHiringGate(db: Database.Database, job: JobLike, fetchImpl: typeof fetch = fetch, opts: { now?: number; quotes?: Map<string, QuoteEvidence[]>; postingTitles?: Map<string, string>; careersGet?: Get } = {}): Promise<{ required: boolean; checked: number; passed: number; demoted: number; demotions: { company: string; url: string; reason: string }[] }> {
  const none = { required: false, checked: 0, passed: 0, demoted: 0, demotions: [] as { company: string; url: string; reason: string }[] }
  if (!salesHiringRequired(job.query, job.icp)) return none
  const demotions = none.demotions
  const roles = requestedHiringRoles(job.query, job.icp).filter(roleNeedsSourceProof)
  let signalTerms: string[] = []
  try { signalTerms = JSON.parse(job.icp ?? '{}').signals ?? [] } catch { /* no profile */ }
  const eventRequired = needsEventBeyondHiring(signalTerms, job.query ?? '')
  const stage = requestedStage(job.query, job.icp)
  const windowDays = parseWindowDays(job.query ?? '') ?? 90
  // #380 / #204: "seed funding OR first sales hire" compiled as one OR. Either branch, proven on its own clock, keeps the lead; with no such OR, both halves stay required.
  const or = salesGateOr(job.query, job.icp)
  // #1122 (case 1): a "new <role>" branch is met by a dated posting for that role too, so its titles are requested roles (read by the same reader).
  const eventDays = or ? or.event.within_days ?? windowDays : windowDays, hireDays = or ? or.hiring.within_days ?? windowDays : windowDays
  // Qodo #1509 M7: each "new <role>" branch keeps its own clock; a title requested by both branches is met on either clock (the longer one).
  const roleDays = new Map<string, number>()
  for (const c of or?.newRoles ?? []) for (const r of requestedHiringRoles(`hiring ${c.role ?? ''}`, null).filter(roleNeedsSourceProof)) {
    const had = roles.some(x => x.normalized === r.normalized)
    if (!had) roles.push(r)
    roleDays.set(r.normalized, Math.max(roleDays.get(r.normalized) ?? (had ? hireDays : 0), c.within_days ?? windowDays))
  }
  const clockFor = (r: RequestedHiringRole) => roleDays.get(r.normalized) ?? hireDays
  // Qodo on #1522 (2): a title matching several requested roles (overlapping names) is fresh on the longest of their clocks.
  const titleClock = (title: string) => { const ds = roles.filter(r => matchedHiringRole(title, [r])).map(clockFor); return ds.length ? Math.max(...ds) : hireDays }
  const widestHireDays = Math.max(hireDays, ...roleDays.values())
  const inClock = (dt: string | null | undefined, days: number) => { const t = dt ? Date.parse(dt) : NaN; return Number.isFinite(t) && t <= (now + 86_400) * 1000 && now * 1000 - t <= days * 86_400_000 }
  // Qodo #1509 M8: every event branch of the OR, each on its own clock.
  const eventBranches = or ? (or.events?.length ? or.events : [or.event]) : []
  // Qodo on #1522 (3): a stage-free funding branch never inherits another funding branch's stage; with one funding branch the request's stage is its own.
  const fundingBranches = eventBranches.filter(e => e.kind === 'funding').length
  // Qodo #1522: each branch is read as itself. A funding branch is a completed raise (its own stage, else the request's); an event branch must show
  // its own event and object (eventMatches), never any event, and is never read as a raise because another branch names funding.
  const branchShown = (e: Condition, excerpt: string, signal: string, company: string) => e.kind === 'funding'
    ? quoteShowsEvent(excerpt, signal, true, company, stageOf(e.stage) ?? (fundingBranches > 1 ? null : stage))
    : eventBranchShown(e.event, e.object, excerpt, signal, company)
  const fundingAsked = requestAsksFunding(job.query, job.icp)
  const where = whereOf(job.icp)
  const now = Math.floor((opts.now ?? Date.now()) / 1000)
  const leads = db.prepare(
    `SELECT id, company, company_domain, evidence_excerpt, signal, why, dedup_key, source_url, event_date, event_date_proof FROM leads
     WHERE scan_job_id = ? AND review_reason IS NULL AND confidence IS NOT NULL AND human_confirmed_at IS NULL AND company <> '' ORDER BY score DESC`,
  ).all(job.id) as { id: string; company: string; company_domain: string | null; evidence_excerpt: string | null; signal: string; why: string | null; dedup_key: string | null; source_url: string; event_date: string | null; event_date_proof: string | null }[]
  const setWhy = db.prepare('UPDATE leads SET why = ? WHERE id = ?')
  const demote = db.prepare('UPDATE leads SET review_reason = ?, confidence = NULL, why = ? WHERE id = ? AND review_reason IS NULL')
  const counts = db.prepare('UPDATE scan_jobs SET verified = MAX(COALESCE(verified, 0) - 1, 0), needs_review = COALESCE(needs_review, 0) + 1 WHERE id = ?')
  let passed = 0, demoted = 0, lookups = 0
  const lookupLimit = boardLookups()
  const passedIds: string[] = []
  // Ownership (the reclaim failure class): a reaped and re-claimed job has a higher attempts number; the stale attempt must
  // STOP writing (evidence, demotions, check rows alike - the class, not one slice). Checked per lead, inline, not assumed
  // from an earlier assert. Fail-open on a DB error: the write itself would throw loudly if the store were gone.
  const owned = () => {
    try {
      const r = db.prepare('SELECT status, attempts FROM scan_jobs WHERE id = ?').get(job.id) as { status: string; attempts: number } | undefined
      return !!r && (r.status === 'running' || r.status === 'done') && (typeof job.attempts !== 'number' || r.attempts === job.attempts)
    } catch { return true }
  }
  let stopped = false
  for (const l of leads) {
    if (!owned()) { stopped = true; break } // a newer attempt owns the job and will re-run the whole check; write nothing more
    try {
    // Evidence for THIS lead: its own saved quote, plus other verified candidates' quotes for the same company that are identity-compatible (see evidenceCompatible).
      const others = (l.dedup_key ? opts.quotes?.get(l.dedup_key) ?? [] : []).filter(q => evidenceCompatible(q.url, l.company, l.company_domain))
      const quotes: QuoteEvidence[] = [{ url: l.source_url, excerpt: l.evidence_excerpt ?? '', date: null }, ...others]
      // The EVENT half must stand on its own: the quote that shows the event agrees with the requested place, and (when it came from another candidate) carries its OWN date inside the window.
      // A current job in the right city never validates a funding quote from another place, and its date is never the funding event's date.
      // Under an OR the event branch alone can keep the lead, so the lead's own quote must carry its own date inside the event branch's clock too.
      const eventQuotes = quotes.filter((q, i) => eventQuoteUsable(q, i === 0 ? l.event_date : q.date, l.company, where, eventDays, now, i === 0 && !or))
      const demoteFor = (reason: string, why: string) => { if (demote.run(reason, (why + (l.why ?? '')).trim().slice(0, WHY_MAX), l.id).changes) { counts.run(job.id); demoted++; demotions.push({ company: l.company, url: l.source_url, reason }) } }
      // The event half first: a hiring page alone (a job ad) does not show seed funding / an opening, whatever it says about the company.
      const eventShown = or
        ? eventBranches.some(e => quotes.some((q, i) => eventQuoteUsable(q, i === 0 ? l.event_date : q.date, l.company, where, e.within_days ?? windowDays, now, false) && branchShown(e, q.excerpt, l.signal, l.company)))
        : eventQuotes.some(q => quoteShowsEvent(q.excerpt, l.signal, fundingAsked, l.company, stage))
      if (or && eventShown) { passed++; passedIds.push(l.id); continue }   // the OR's event branch is proven: the hiring branch is not needed (no board lookup)
      // Under an OR, a hiring quote is proof only with its own date inside the hiring branch's clock (the lead's row date for its own quote).
      const hireQuotes = or ? quotes.filter((q, i) => { const dt = i === 0 ? l.event_date : q.date, t = dt ? Date.parse(dt) : NaN; return Number.isFinite(t) && t <= (now + 86_400) * 1000 && now * 1000 - t <= hireDays * 86_400_000 }) : quotes
      // Under an OR neither branch is proven when the lead is demoted below: the reason names both.
      const neither = or ? `Neither branch proven (the request accepts either): no source quote dated in the last ${eventDays} days affirms this company ${stage && fundingAsked ? `raised a ${stage} round` : 'had the event the request names'} (a different stage, a negated or planned raise, or another company's raise does not count), and no sales-hiring evidence. ` : ''
      if (!or && eventRequired && !eventShown) {
        demoteFor(NO_EVENT, stage && fundingAsked ? `No event evidence: no source quote affirms this company raised a ${stage} round (a different stage, a negated or planned raise, or another company's raise does not count). ` : `No event evidence: the source quote shows hiring but not the funding or event the request asks for. `)
        continue
      }
      // Qodo #1509 H3 / #1512 M5: only a quote whose day is bound to it on its own source (page_bound) dates a completed hire; a structured posting day never does.
      const joinedQuotes = hireQuotes.filter(q => (q === quotes[0] ? l.event_date_proof : q.dateProof) === 'page_bound')
      // Qodo #1512 H2: every completed-hire alternative is tried before the first-hire branch can demote the lead.
      // #1122: a "new <role>" branch is also met by a dated quote saying the person joined (the same completed-hire reader as above).
      // Qodo #1509 H3: only a quote whose day is bound to it on its own source (page_bound) dates a joined hire; a structured posting day never does.
            { const nr = (or?.newRoles ?? []).find(c => (c.role ?? '').split('/').some(alt => quotes.filter((q, i) => (i === 0 ? l.event_date_proof : q.dateProof) === 'page_bound' && inClock(i === 0 ? l.event_date : q.date, c.within_days ?? windowDays)).some(q => quoteShowsCompletedHire(q.excerpt, l.company, alt.toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 2 && !['of', 'the', 'and', 'for', 'an'].includes(w)), false))))
        if (nr) { setWhy.run((`New ${nr.role} joined: a dated source says the hire was made. ${l.why ?? ''}`).trim().slice(0, WHY_MAX), l.id); passed++; passedIds.push(l.id); continue } }
      // #876: the OR's hiring branch is a COMPLETED hire: only a dated quote saying the hire was made proves it. An open vacancy or job board never does,
      // so no board lookup is made for it.
      if (or?.hiring.kind === 'hire_made') {
        const rw = (or.hiring.role ?? '').toLowerCase().split(/[^a-z]+/).filter(w => w.length >= 2 && !['of', 'the', 'and', 'for', 'an'].includes(w))
        if (joinedQuotes.some(q => quoteShowsCompletedHire(q.excerpt, l.company, rw, !!or.hiring.first))) { passed++; passedIds.push(l.id); continue }
        demoteFor(NO_SALES_HIRING, `${neither}No completed-hire evidence: no dated source quote says this company made the hire (an open vacancy does not count). `)
        continue
      }
      if (!roles.length && !or && jobAdQuoteRole(l.evidence_excerpt, l.company, [])) { passed++; passedIds.push(l.id); continue } // #1121: its own job ad names a sales vacancy
      if (!roles.length && hireQuotes.some(q => quoteNamesSalesHiring(q.excerpt, l.signal, l.company))) {
        const o = others.find(q => hireQuotes.includes(q) && quoteNamesSalesHiring(q.excerpt, l.signal, l.company))
        if (!quoteNamesSalesHiring(l.evidence_excerpt, l.signal, l.company) && o) {
          let host = ''; try { host = new URL(o.url).hostname.replace(/^www\./, '') } catch { /* keep blank */ }
          setWhy.run((`Hiring sales: named in a verified source${host ? ` (${host})` : ''}${o.date ? `, dated ${o.date}` : ''}. ${l.why ?? ''}`).trim().slice(0, WHY_MAX), l.id)
        }
        passed++; passedIds.push(l.id); continue
      }
      // #1095 (live staging trial): a requested role proven by the lead's OWN cited posting on a public job board (Greenhouse / Lever / Ashby).
      // The verifier already read that posting through the board's API record, bound it to this company (#1126: the board's stated name or its
      // whole slug) and dated it by the board's own first-published day (ats_structured). When that day is inside the hiring clock and the
      // record's own TITLE is the requested role (opts.postingTitles: the title the verifier read from the record, by posting), the posting IS
      // the role evidence: no website domain is needed to find the board again (the trial's own-board leads had none and were held).
      // Run 9697d013 (LiveKit, Uare.ai): the own board-dated posting is proof for an open-vacancy hiring branch of an OR request too (a completed-hire
      // branch returned above), and for a request that names no title (by the generic sales titles). Its title must still be the role.
      {
        const ownRoles = roles.length ? roles : GENERIC_GTM_ROLES
        const ats = atsPostingRef(l.source_url), pk = postingKey(l.source_url)
        const t = l.event_date ? Date.parse(l.event_date) : NaN
        const own = !!ats && l.event_date_proof === 'ats_structured' && Number.isFinite(t) && t <= (now + 86_400) * 1000 && now * 1000 - t <= widestHireDays * 86_400_000
        // Run 2593ed95 (Wellhub): a lead whose own board-dated posting came in without the verifier's title record (company-first discovery)
        // reads that title from the same board API record, for exactly this posting; an unreadable record leaves it unproven, as before.
        const title = own && pk ? opts.postingTitles?.get(pk) ?? (ats ? await boardRecordTitle(ats, fetchImpl) : '') : ''
        const m0 = title ? titleIsRole(title, ownRoles) : null
        const m = m0 && inClock(l.event_date, titleClock(title)) ? m0 : null   // the matched title's own branch clock (Qodo #1509 M7)
        if (ats && m) {
          const board = BOARD_LABEL[ats.kind]
          // one posting, one hiring row: an enrichment for this posting already stored under any of its URLs is not written again (XHawk on #1155)
          const stored = db.prepare("SELECT source_url FROM lead_enrichments WHERE lead_id = ? AND kind IN ('hiring', 'hiring-role') AND source_url IS NOT NULL").all(l.id) as { source_url: string }[]
          if (!stored.some(e => postingKey(e.source_url) === pk)) addEnrichment(db, job.user_id, l.id, { connector: `signals:${ats.kind}-gtm`, kind: 'hiring', value: `Open role on its ${board} job board: ${title} - posted ${l.event_date}`.slice(0, 254), label: [`Requested role: ${m.term}`, `${board} first-published date read from the posting`].join('; ').slice(0, 200), confidence: 60, source_url: l.source_url, source_date: l.event_date!, retrieved_at: now })
          passed++; passedIds.push(l.id); continue
        }
        // #1121: the lead's own verified quote is its job ad naming the requested role, and the lead's own date is inside the hiring clock
        // a structured posting title the verifier read and rejected is the vacancy: the quote never overrides it (review at 541c6f4e)
        const ad = roles.length && !or && !title && Number.isFinite(t) && t <= (now + 86_400) * 1000 && now * 1000 - t <= hireDays * 86_400_000 ? jobAdQuoteRole(l.evidence_excerpt, l.company, roles) : null
        if (ad) {
          setWhy.run((`Hiring for ${ad.term}: named in its own job ad${l.event_date ? `, dated ${l.event_date.slice(0, 10)}` : ''}. This may relate to your offer; buying need isn't verified. ` + (l.why ?? '')).trim().slice(0, WHY_MAX), l.id)
          passed++; passedIds.push(l.id); continue
        }
      }
      // #1121: company dedup can retain a funding article instead of its verified job posting. The
      // other posting still proves the requested vacancy, but only with its own date and the board
      // title the verifier read (never a role merely mentioned in a different vacancy body).
      if (roles.length && !or) {
        const posting = others.find(q => {
          const t = q.date ? Date.parse(q.date) : NaN
          // Use the verifier-read employer and title from this exact quote. A stated
          // company outranks the slug, even when the vacancy body mentions the lead.
          return q.dateProof === 'ats_structured' && !!atsPostingRef(q.url) && !!q.board?.title && boardNamesCompany(q.board, companyKey(l.company)) && !!titleIsRole(q.board.title, roles) && Number.isFinite(t) && t <= (now + 86_400) * 1000 && now * 1000 - t <= hireDays * 86_400_000
        })
        if (posting?.board?.title) {
          const title = posting.board.title
          const role = titleIsRole(title, roles)!
          addEnrichment(db, job.user_id, l.id, { connector: 'scan:verified-posting', kind: 'hiring', value: `Open role on its job board: ${title} - posted ${posting.date}`.slice(0, 254), label: `Requested role: ${role.term}; ${posting.excerpt}`.slice(0, 200), confidence: 60, source_url: posting.url, source_date: posting.date!, retrieved_at: now })
          setWhy.run((`Hiring for ${role.term}: ${title} in its verified job posting, dated ${posting.date}. This may relate to your offer; buying need is not verified. ` + (l.why ?? '')).trim().slice(0, WHY_MAX), l.id)
          passed++; passedIds.push(l.id); continue
        }
      }
      if (l.company_domain && lookups >= lookupLimit) {
        // A processing limit never lets a lead through unproven: it is held, and the card says it was not checked (unknown, not absent).
        demoteFor(NO_SALES_HIRING, `${neither}No sales-hiring evidence: not checked - this scan had more leads than the job-board lookup limit (${lookupLimit}). `)
        continue
      }
      if (l.company_domain) lookups++
      let boardFetchThrew = false
      const gbz = l.company_domain ? await atsGtmBoard(l.company, l.company_domain, fetchImpl, { windowDays: widestHireDays, now: (opts.now ?? Date.now()), ...(roles.length ? { roleMatch: (title: string) => !!matchedHiringRole(title, roles) } : {}), ...(roleDays.size ? { windowFor: titleClock } : {}) }).catch(() => { boardFetchThrew = true; return null }) : null
      if (l.company_domain && !owned()) { stopped = true; break } // reclaimed DURING this lead's async fetch: the resolved result is this attempt's observation but must not be WRITTEN by it - the new owner re-runs
      const g = gbz?.hiring ?? null
      // The board must be the lead's OWN: under a domain the cited page is hosted on (or the user confirmed). A board found through a domain matched only
      // by company name (a probe, a link label) could belong to a larger same-name company: its roles are not this lead's hiring.
      // The board is bound to the lead's domain when the cited page is hosted on it / the user confirmed it, or when the board's OWN postings name that same
      // domain (a company-site address or link inside the posting text).
      const heuristic = !!g && g.via === 'domain' && domainRelationship(db, job.user_id, l.id, l.company_domain) !== 'established' && !(g.domain && l.company_domain && g.domain.replace(/^www\./, '') === l.company_domain.replace(/^www\./, ''))
      // #533 check-history: ONE append-only row per lead per completed board check, inline in the live-fetch path (never from a
      // cached/replayed payload, so created_at is seconds after the real fetch and no replay can masquerade as a fresh check). Never
      // attempted (no domain, lookup cap, quote proof) = NO row. results is the exact pre-cap deduped listing count read from the
      // actual response; -1 when no count is honestly attributable (failure, unbound board, contradiction). A genuinely re-executed
      // fetch (new attempt, new scan) truthfully appends a second row; evidence rows stay immutable and are never rewritten.
      if (l.company_domain && gbz) {
        // Per-board truth: the SETTLED board gets the outcome row; EVERY probed-and-errored board gets its own
        // fetch_failed row (even when a later board settled - the failure is still a fact of this check); a board never
        // probed gets no row; 'no_board_found' is claimed only when every probe answered cleanly. results = the exact
        // pre-cap count of DEDUPED LISTED TITLES read from the actual response (identical titles collapse; it is not a
        // posting count), -1 when no count is honestly attributable to this lead (failure / unbound / rejected).
        const capped = (x: { listedCountAll: number; allListed: string[] }) => x.listedCountAll > x.allListed.length ? '_partial_capped' : ''
        let settled: { status: string; results: number; board: string } | null = null
        if (gbz.contradictory) settled = { status: 'checked_rejected', results: -1, board: g?.board ?? gbz.checked?.board ?? 'unknown' }
        else if (g) settled = g.via === 'domain' && !heuristic ? { status: `checked_bound${capped(g)}`, results: g.listedCountAll, board: g.board } : { status: 'checked_unbound', results: -1, board: g.board }
        else if (gbz.checked) {
          const cc = gbz.checked
          const heuristicC = cc.via === 'domain' && domainRelationship(db, job.user_id, l.id, l.company_domain) !== 'established' && !(cc.domain && l.company_domain && cc.domain.replace(/^www\./, '') === l.company_domain.replace(/^www\./, ''))
          settled = cc.via === 'domain' && !heuristicC ? { status: `checked_zero_match${capped(cc)}`, results: cc.listedCountAll, board: cc.board } : { status: 'checked_unbound', results: -1, board: cc.board }
        }
        if (settled) audit(db, { tenantId: job.user_id, connector: 'check:ats-board', jobId: job.id, lookup: `${l.id} (gate) ${settled.board}`.slice(0, 200), status: settled.status, results: settled.results })
        else if (gbz.probeErrors.length === 0 && !gbz.fetchAborted) audit(db, { tenantId: job.user_id, connector: 'check:ats-board', jobId: job.id, lookup: `${l.id} (gate)`.slice(0, 200), status: 'no_board_found', results: -1 })
        if (!gbz.fetchAborted) for (const b of gbz.probeErrors) if (b !== settled?.board) audit(db, { tenantId: job.user_id, connector: 'check:ats-board', jobId: job.id, lookup: `${l.id} (gate) ${b}`.slice(0, 200), status: 'fetch_failed', results: -1 }) // aborted mid-check: our own cancel is not a board failure; a COMPLETED check's row above still writes
      } else if (l.company_domain && boardFetchThrew) audit(db, { tenantId: job.user_id, connector: 'check:ats-board', jobId: job.id, lookup: `${l.id} (gate)`.slice(0, 200), status: 'fetch_failed', results: -1 })
      if (g && g.via === 'domain' && !heuristic) {
        const p = g.postings[0]
        const match = matchedHiringRole(p.title, roles)
        const line = roles.length ? `Hiring for ${p.title} (requested: ${match!.term}), posted ${p.date}. This may relate to your offer; buying need isn't verified. ` : `Hiring sales: ${p.title} posted ${p.date} on its ${BOARD_LABEL[g.board]} job board (${l.company_domain}). `
        setWhy.run((line + (l.why ?? '')).trim().slice(0, WHY_MAX), l.id)
        { const dn = g.postings.length // dated postings actually READ; a '+' when the detail read itself was capped - never a masked total
          addEnrichment(db, job.user_id, l.id, { connector: `signals:${g.board}-gtm`, kind: 'hiring', value: `${dn}${g.datedCapped ? '+' : ''} sales/GTM role${dn === 1 && !g.datedCapped ? '' : 's'} posted, newest ${g.newest}`, label: (g.postings.map(x => x.title).slice(0, 3).join('; ') + ` (${Math.min(dn, 3)} of ${dn}${g.datedCapped ? '+' : ''} dated shown; ${g.listedCount} listed titles${g.listedCount > g.allTitles.length ? `, sample capped at ${g.allTitles.length}` : ''})`).slice(0, 200) || null, confidence: 70, source_url: g.url, source_date: g.newest, retrieved_at: now }) }
        const existingEvidence = db.prepare("SELECT kind, connector, value, source_date, retrieved_at, source_url FROM lead_enrichments WHERE lead_id = ? AND kind IN ('hiring', 'hiring-role')").all(l.id) as import('../signals/ats-gtm.ts').ExistingEvidenceRow[]
        for (const e of withRepostHistory(postingEvidence(g, now, null), g.board, existingEvidence)) addEnrichment(db, job.user_id, l.id, { ...e, label: roles.length ? `Requested role: ${matchedHiringRole(e.value.split(' - posted ')[0], roles)!.term}; ${e.label}`.slice(0, 200) : e.label })
        { const checkedDay = new Date(now * 1000).toISOString().slice(0, 10)
          const auditRows = withRepostHistory(boardTitleAudit(g, now, checkedDay, null), g.board, existingEvidence)
          for (const e of auditRows) addEnrichment(db, job.user_id, l.id, e) // #533: board-title audit sample
          addEnrichment(db, job.user_id, l.id, boardCoverageRow(g, auditRows.length, Math.min(g.postings.length, 3), now, checkedDay)) }
        { const checkedDay2 = new Date(now * 1000).toISOString().slice(0, 10)
          const covered = new Set(g.allTitles.map(x => x.trim().toLowerCase())) // dated rows + filtered audit rows already cover the whole filtered sample
          const coveredCount = g.allListed.filter(t => covered.has(t.trim().toLowerCase())).length
          const full = withRepostHistory(fullListingAuditRows(g.board, g.boardUrl, g.allListed, covered, now, checkedDay2, null), g.board, existingEvidence)
          for (const e of full) addEnrichment(db, job.user_id, l.id, e) // #533 breadth: sampled titles in NEITHER dated nor filtered stores, so requested-role absence within the sample is auditable
          addEnrichment(db, job.user_id, l.id, fullListingCoverageRow(g.board, g.boardUrl, g.listedCountAll, g.allListed, coveredCount, full.length, now, checkedDay2)) }
        passed++; passedIds.push(l.id); continue
      }
      if (!g && gbz?.checked && !gbz.contradictory) {
        const c = gbz.checked
        const heuristicC = c.via === 'domain' && domainRelationship(db, job.user_id, l.id, l.company_domain) !== 'established' && !(c.domain && l.company_domain && c.domain.replace(/^www\./, '') === l.company_domain.replace(/^www\./, ''))
        if (c.via === 'domain' && !heuristicC) {
          const checkedDay = new Date(now * 1000).toISOString().slice(0, 10)
          const existingEvidence = db.prepare("SELECT kind, connector, value, source_date, retrieved_at, source_url FROM lead_enrichments WHERE lead_id = ? AND kind IN ('hiring', 'hiring-role')").all(l.id) as import('../signals/ats-gtm.ts').ExistingEvidenceRow[]
          const checkedRows = withRepostHistory(checkedAuditRows(c, hireDays, now, checkedDay, null), c.board, existingEvidence)
          for (const e of checkedRows) addEnrichment(db, job.user_id, l.id, e) // #533 F-B: zero-match audit trail
          addEnrichment(db, job.user_id, l.id, checkedCoverageRow(c, hireDays, now, checkedDay))
          { const covered = new Set(checkedRows.map(r => r.value.replace(/^Unconfirmed: /, '').trim().toLowerCase())) // titles the zero-match audit just stored, actual inserted shapes
            const coveredCount = c.allListed.filter(t => covered.has(t.trim().toLowerCase())).length
            const full = withRepostHistory(fullListingAuditRows(c.board, c.boardUrl, c.allListed, covered, now, checkedDay, null), c.board, existingEvidence)
            for (const e of full) addEnrichment(db, job.user_id, l.id, e) // #533 breadth: sampled titles in NEITHER store - absence within the sample is auditable
            addEnrichment(db, job.user_id, l.id, fullListingCoverageRow(c.board, c.boardUrl, c.listedCountAll, c.allListed, coveredCount, full.length, now, checkedDay)) }
        }
      }
      // No usable job board: the company's OWN careers page (https, robots.txt obeyed, same domain) may list an open sales role. The domain must be established, or the careers
      // page itself must name the company and agree on the requested place (a same-name company elsewhere does not). Saved: URL, quote, retrieval time (not a posting date).
      let careersNote = ''
      if (l.company_domain && opts.careersGet) {
        const c = await careersSalesVacancy(l.company_domain, opts.careersGet, { now: opts.now, company: l.company, ...(roles.length ? { roleMatch: (title: string) => !!matchedHiringRole(title, roles) } : {}) }).catch(() => null)
        if (!owned()) { stopped = true; break } // reclaimed DURING the careers fetch: nothing the stale attempt resolved may be written (audit rows included)
        // #533 direct-career check-history: the same append-only discipline as the ATS board check. A clean absence answer
        // (page read, no open sales role / closed marker / no careers page) gets results 0; anything uncertain (fetch failed,
        // robots unreachable, unverified job, wrong domain, rejected) is -1 - never reported as 'none found'.
        if (c === null) audit(db, { tenantId: job.user_id, connector: 'check:careers-page', jobId: job.id, lookup: `${l.id} (gate) careers`.slice(0, 200), status: 'fetch_failed', results: -1 })
        else if (c.vacancy) {
          const v = c.vacancy
          const established = domainRelationship(db, job.user_id, l.id, l.company_domain) === 'established'
          const namesCompany = norm(v.pageText).includes(norm(l.company).replace(/\s/g, '')) || norm(v.pageText).replace(/\s/g, '').includes(norm(l.company).replace(/\s/g, ''))
          const place = whereOf(job.icp).length ? placeAgreement(v.pageText, whereOf(job.icp), l.company) : 'no_geography'
          if (established || (namesCompany && (place === 'agrees' || place === 'no_geography'))) {
            const day = new Date(v.retrievedAt * 1000).toISOString().slice(0, 10)
            const roleMatch = roles.length ? matchedHiringRole(v.title, roles) : null
            // #533 AC4: when the careers link IS a public ATS posting, its board-supplied first-published date is the freshness date (never
            // updated_at, never the retrieval day). Inside the window -> dated evidence; older -> long-open, repost history unknown, NOT current
            // hiring (the lead is held, as a stale board posting is). No date supplied -> unchanged: date unknown, the retrieval day is only 'checked'.
            const posted = v.posted ?? null
            const pt = posted ? Date.parse(`${posted}T00:00:00Z`) : NaN
            const vDays = roleMatch ? titleClock(v.title) : hireDays   // Qodo #1522: a requested new-role title keeps its own clock
            const longOpen = !!posted && !(Number.isFinite(pt) && pt <= (now + 86_400) * 1000 && now * 1000 - pt <= vDays * 86_400_000)
            const dated = posted ? ` - posted ${posted}` : ''
            const dateLabel = posted ? `${BOARD_LABEL[v.postedBoard ?? 'greenhouse']} first-published date read from the linked posting; ` : ''
            const existingC = db.prepare("SELECT kind, connector, value, source_date, retrieved_at, source_url FROM lead_enrichments WHERE lead_id = ? AND kind IN ('hiring', 'hiring-role')").all(l.id) as import('../signals/ats-gtm.ts').ExistingEvidenceRow[]
            // a careers row whose posting id / URL is already stored from an ATS board (or vice versa) is labeled the same posting, counted once
            const careersRow = (kind: 'hiring' | 'hiring-role', value: string, label: string, confidence: number | null) => withRepostHistory([{ connector: 'signals:careers-gtm', kind, value: value.slice(0, 254), label: label.slice(0, 200), confidence, source_url: v.url, source_date: posted ?? day, retrieved_at: v.retrievedAt }], 'careers', existingC)[0]
            audit(db, { tenantId: job.user_id, connector: 'check:careers-page', jobId: job.id, lookup: `${l.id} (gate) careers`.slice(0, 200), status: `${roleMatch ? 'checked_vacancy_requested_role' : 'checked_vacancy'}${longOpen ? '_long_open' : ''}`, results: 1 })
            if (longOpen) {
              // Stored as an audit row (kind hiring-role, unscored), never as a hiring signal: a long-open posting is not renewed demand.
              addEnrichment(db, job.user_id, l.id, careersRow('hiring-role', `Open ${roleMatch || roles.length ? '' : 'sales '}role on its careers page: ${v.title}${dated}`, `Long-open: first published ${posted}, older than the last ${hireDays} days (repost history unknown, not renewed demand)${roleMatch ? `; requested role: ${roleMatch.term}` : ''}; ${v.quote}`, null))
              careersNote = `its careers page links ${v.title}${roleMatch ? ` (requested: ${roleMatch.term})` : ''}, but that ${BOARD_LABEL[v.postedBoard ?? 'greenhouse']} posting was first published ${posted}, older than the last ${hireDays} days (long-open; repost history unknown) - not current hiring evidence. `
            } else if (roleMatch) {
              setWhy.run((`Hiring for ${v.title} (requested: ${roleMatch.term}) on its careers page (${l.company_domain}), ${posted ? `posted ${posted}` : `checked ${day}`}. This may relate to your offer; buying need isn't verified. ` + (l.why ?? '')).trim().slice(0, WHY_MAX), l.id)
              addEnrichment(db, job.user_id, l.id, careersRow('hiring', `Open role on its careers page: ${v.title}${dated}`, `Requested role: ${roleMatch.term}; ${dateLabel}${v.quote}`, 60))
              passed++; passedIds.push(l.id); continue
            } else if (!roles.length) {
              setWhy.run((`Hiring sales: ${v.title} listed on its careers page (${l.company_domain}), ${posted ? `posted ${posted}` : `checked ${day}`}. ` + (l.why ?? '')).trim().slice(0, WHY_MAX), l.id)
              addEnrichment(db, job.user_id, l.id, careersRow('hiring', `Open sales role on its careers page: ${v.title}${dated}`, `${dateLabel}${v.quote}`, 60))
              passed++; passedIds.push(l.id); continue
            } else {
              // AC3: requested roles were named and this verified vacancy matched none - generic careers hiring is recorded as
              // generic (never role-qualified) and the lead is still demoted below for the missing role match.
              addEnrichment(db, job.user_id, l.id, careersRow('hiring', `Open sales role on its careers page: ${v.title}${dated}`, `generic hiring - no requested-role match in the sampled roles; ${dateLabel}${v.quote}`, 60))
              careersNote = `its careers page lists ${v.title}, a sales/GTM role; no requested-role match among the sampled open roles (up to 3 verified per page across ${c.readPages ?? c.pages} page${(c.readPages ?? c.pages) === 1 ? '' : 's'} read - a match outside the sample is not excluded). `
            }
          } else {
            audit(db, { tenantId: job.user_id, connector: 'check:careers-page', jobId: job.id, lookup: `${l.id} (gate) careers`.slice(0, 200), status: 'checked_rejected', results: -1 })
            careersNote = `its careers page lists ${v.title} but the page is not established as this company's (${namesCompany ? 'place not confirmed' : 'company not named'}). `
          }
        } else {
          const clean = c.reason === 'no_open_sales_role' || c.reason === 'closed_marker' || c.reason === 'no_careers_page'
          audit(db, { tenantId: job.user_id, connector: 'check:careers-page', jobId: job.id, lookup: `${l.id} (gate) careers`.slice(0, 200), status: `checked_${c.reason}`.slice(0, 100), results: clean ? 0 : -1 })
          careersNote = `its careers page was checked: ${c.reason.replace(/_/g, ' ')}. `
        }
      }
      const line = heuristic
        ? `No sales-hiring evidence: a job board was found only through ${l.company_domain}, a domain matched by company name, so it is not established as this company's board. `
        : `No sales-hiring evidence: no ${roles.length ? `source-matched requested role (${roles.map(r => r.term).join(' or ')})` : 'sales or GTM posting'} dated in the last ${hireDays} days was found on a public job board tied to ${l.company_domain ?? 'a confirmed company domain (none found)'} (a board that could not be reached looks the same as none, so this is unconfirmed, not proof the company is not hiring). `
      // Under an OR a board that could not be read is said plainly: the hiring branch was not checked (held, never passed).
      const notChecked = or && !!l.company_domain && (boardFetchThrew || (!!gbz && !g && !gbz.checked && !gbz.contradictory && (gbz.probeErrors.length > 0 || gbz.fetchAborted)))
      demoteFor(NO_SALES_HIRING, neither + (notChecked ? `No sales-hiring evidence: not checked - the job-board lookup for ${l.company_domain} failed. ` : line) + careersNote)
    } catch (e) {
      // A required gate that errors on a lead is a FAIL, never a pass: the lead is held with the failure as its reason.
      if (demote.run(SALES_GATE_FAILED, `Sales-hiring check failed (${(e instanceof Error ? e.message : 'error').slice(0, 80)}): not verified. ${l.why ?? ''}`.trim().slice(0, WHY_MAX), l.id).changes) { counts.run(job.id); demoted++; demotions.push({ company: l.company, url: l.source_url, reason: SALES_GATE_FAILED }) }
    }
  }
  if (stopped) return { required: true, checked: passed + demoted, passed, demoted, demotions } // stale attempt: the new owner re-runs the whole gate; nothing more is written
  // The gate ran again and PASSED these leads: a failed-gate marker from an earlier run no longer holds them.
  releaseHeld(db, job.user_id, job.id, passedIds)
  // #1201 rule 3: a passed lead's card names each model signal that was used for matching but not imposed (the user's words never asked for it).
  { const note = signalsNotRequired(signalTerms, job.query ?? '').slice(0, 2).map(notRequiredLine).join('')
    if (note) for (const id of passedIds) {
      const cur = (db.prepare('SELECT why FROM leads WHERE id = ?').get(id) as { why: string | null } | undefined)?.why ?? ''
      if (!cur.includes(note.trim())) setWhy.run(`${cur.trim().slice(0, Math.max(0, WHY_MAX - note.length - 1))} ${note}`.trim(), id)
    } }
  // The DURABLE pass record. A lead the gate passed but whose record could not be written is held by default (held-state.ts), never assumed passed.
  for (const id of passedIds) {
    try { addEnrichment(db, job.user_id, id, { connector: 'scan:gate', kind: 'gate_passed', value: roles.length ? 'requested_role_v1' : 'sales_hiring', label: 'The required sales-hiring check passed', confidence: null, source_url: 'https://invalid.example/', source_date: new Date().toISOString().slice(0, 10), retrieved_at: Math.floor(Date.now() / 1000) }) } catch { /* no record: the lead stays held */ }
  }
  audit(db, { tenantId: job.user_id, connector: 'scan:sales-hiring-gate', jobId: job.id, lookup: `${leads.length} leads, window ${windowDays}d`.slice(0, 200), status: demoted ? 'demoted' : 'ok', results: passed })
  return { required: true, checked: leads.length, passed, demoted, demotions }
}

// The required gate itself failed (it threw before or between leads): every lead still verified is held. Never a pass. The held set is returned IN MEMORY whether or not the
// database write landed: "the row still says verified" is not proof the gate passed, so callers (the actionable classification, the run report) use this set, not the row.
export interface HeldLead { id: string; company: string; url: string; reason: string; written: boolean }
export function failClosedSalesHiring(db: Database.Database, job: JobLike, message: string): HeldLead[] {
  if (!salesHiringRequired(job.query, job.icp)) return []
  let rows: { id: string; company: string; source_url: string; why: string | null }[] = []
  try { rows = db.prepare("SELECT id, company, source_url, why FROM leads WHERE scan_job_id = ? AND review_reason IS NULL AND confidence IS NOT NULL AND human_confirmed_at IS NULL AND company <> ''").all(job.id) as typeof rows } catch { return [] }
  const out: HeldLead[] = []
  for (const l of rows) {
    let written = false
    try {
      const ch = db.prepare('UPDATE leads SET review_reason = ?, confidence = NULL, why = ? WHERE id = ? AND review_reason IS NULL').run(SALES_GATE_FAILED, `Sales-hiring check failed (${message.slice(0, 80)}): not verified. ${l.why ?? ''}`.trim().slice(0, WHY_MAX), l.id).changes
      if (ch) { db.prepare('UPDATE scan_jobs SET verified = MAX(COALESCE(verified, 0) - 1, 0), needs_review = COALESCE(needs_review, 0) + 1 WHERE id = ?').run(job.id); written = true }
    } catch { /* the write was rejected: the lead is still held in memory */ }
    out.push({ id: l.id, company: l.company, url: l.source_url, reason: SALES_GATE_FAILED, written })
  }
  return out
}

// Persist the held state so every surface that reads the lead row agrees with the in-memory set. Two best-effort writes, each independent of the other:
//   - the marker beside the lead (read by listLeads / exportLeads, which then show the lead as held, not verified),
//   - the job's verified / needs-review counts, adjusted once per newly marked lead (campaign counts follow the same truth).
// A retry of the review write is also made. Returns how many leads were marked. Never throws.
export function persistHeldState(db: Database.Database, job: JobLike, held: HeldLead[], message: string): number {
  let marked = 0
  for (const h of held) {
    try {
      const ch = db.prepare("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, label, confidence, source_url, source_date, retrieved_at) VALUES (?, ?, ?, 'scan:gate', 'gate_failed', ?, ?, NULL, 'https://invalid.example/', ?, ?) ON CONFLICT (lead_id, connector, kind, value) DO NOTHING")
        .run(randomBytes(12).toString('hex'), h.id, job.user_id, SALES_GATE_FAILED, `Sales-hiring check failed: ${message}`.slice(0, 200), new Date().toISOString().slice(0, 10), Math.floor(Date.now() / 1000)).changes
      if (ch) {
        marked++
        if (!h.written) { try { db.prepare('UPDATE scan_jobs SET verified = MAX(COALESCE(verified, 0) - 1, 0), needs_review = COALESCE(needs_review, 0) + 1 WHERE id = ?').run(job.id) } catch { /* the count write was rejected too: the marker still holds */ } }
      }
    } catch { /* no marker: the in-memory set still holds this run's report, trace and classification */ }
  }
  return marked
}
