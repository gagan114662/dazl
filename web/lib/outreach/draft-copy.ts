// #1710: the draft composer. The old template (draftTemplate in service.ts) pasted system wording into the
// email: the address page URL, a "Saved excerpt from this public page:" block with the source URL, and the
// seller's stored profile line after "About <name>:". This composer writes the same facts as a short
// personal note instead:
//
// - The lead's saved signal/excerpt is referenced in prose, in plain words (no quotation marks, no URL):
//   provenance stays in the product UI, not in the prospect's inbox.
// - The seller's offer becomes a sentence ("At dazl, we offer ..." / "we find ..."), never a pasted profile
//   line, and nothing is added to it: literal seller-authored context only, no inferred need, no claimed
//   pain, no personal detail the page did not publish (the template's standing rules).
// - One ask and the same sign-off contract as the template ("Thanks," — the send
//   footer adds the sender's name).
// - Quoted text is cut at a sentence end when one fits the budget, never mid-clause, and an
//   all-caps source line is sentence-cased (short abbreviations keep their caps), so no paste
//   dangles unfinished or shouts.
//
import { parse } from 'tldts'
import { eventDayVerified, isHiringTrigger } from '../scan/scoreboard.ts'
import { evidenceStateOf } from './evidence-state.ts'

export interface DraftCopyLead {
  name?: string | null
  company?: string | null
  signal?: string | null
  evidence_excerpt?: string | null
  confidence?: number | null
  human_confirmed_at?: number | null
  review_reason?: string | null
  event_date?: string | null
  event_date_proof?: string | null
  signal_kind?: string | null
}

export class DraftCopyError extends Error {
  code: 'seller_context_required' | 'seller_offer_required'
  constructor(code: 'seller_context_required' | 'seller_offer_required') {
    super(code)
    this.name = 'DraftCopyError'
    this.code = code
  }
}

// URLs are stripped, not just the source_url field (Qodo): an excerpt or profile line can carry one
// inline ("Hiring details: https://..."), and no URL of any kind belongs in the draft. The composer
// paraphrases in plain words rather than quoting, so removing a URL token does not falsify a quote.
// A record can carry diagnostic lines alongside real evidence or offer text.
// Omit the entire contaminated line so a fragment cannot become a new claim.
const SYSTEM_LINE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|(?:status|error)\s*[:=]\s*)[1-5]\d\d\b|[{}]|^\s*\[\s*["\d\]]|saved excerpt|contact address published|\babout [^:]{1,150}:/i
// Labels from memoryPromptBlock can be copied back by an optional rewrite.
const MEMORY_LABEL = /\b(?:seller['’]s (?:ideal customer profile|positioning|writing tone)|the seller never sells to|common objections and the seller['’]s answers)\s*:/i
// A source line shouted in full caps pastes a log into the inbox. When a line is entirely
// uppercase, sentence-case it: digits are never touched, and short abbreviations keep their caps
// (IBM, US, AE, SDR, CRM) so brands and abbreviations survive; only common short English words
// and longer shouting words come down. A line with any lowercase letter is left alone, so
// mixed-case text (proper nouns, acronyms) survives untouched.
const CAP_WORDS = new Set('a an the and or but not no so if of to in on at by for as is are am be was has had can may get we our he she his her him you i me my its it all any few out off now one two own old new end per via up do go who why how too'.split(' '))
const shouty = (line: string): string => {
  const letters = line.replace(/[^a-zA-Z]/g, '')
  if (letters.length < 6 || letters !== letters.toUpperCase()) return line
  const out = line.split(/\s+/).map(w => {
    if (/\d/.test(w)) return w
    const bare = w.replace(/[^a-zA-Z]/g, '')
    if (bare.length === 1) return bare === 'I' ? w : w.toLowerCase()
    if (bare.length <= 3 && !CAP_WORDS.has(bare.toLowerCase())) return w
    return w.toLowerCase()
  }).join(' ')
  const i = out.search(/[a-zA-Z]/)
  return i === -1 ? out : out.slice(0, i) + out[i].toUpperCase() + out.slice(i + 1)
}
// Contact rows and copied links can lack a scheme. Drop the whole token,
// including query parameters. Do not treat abbreviations or version numbers
// as sites. A brand spelled like a domain may still be the business name.
const SOURCE_TOKEN = /(?:https?:\/\/|\bwww\.|@|\b[\p{L}\p{N}-]{1,63}\.[\p{L}]{2,63}[/#?])/iu
function bareSite(word: string, sourceContext: boolean, wholeOffer = false): boolean {
  if (!word.includes('.')) return false
  const host = word.replace(/^[\p{P}<>]+|[\p{P}<>]+$/gu, '')
  if (!/^[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.[\p{L}]{2,63}$/u.test(host)) return false
  if (/\.(?:example|test|invalid|localhost)$/i.test(host)) return true
  if (!parse(host).isIcann) return false
  // A branded product can itself have a public suffix. Keep its spelling
  // in ordinary prose, but never keep a labeled or wrapped source link.
  if (sourceContext || !word.startsWith(host)) return true
  return !wholeOffer && !/\p{Lu}/u.test(host)
}
const sourceContext = (prefix: string) => /(?:\b(?:source|link|website|url|visit|see)\b\s*:?|:)\s*$/i.test(prefix)
const systemLine = (line: string) => SYSTEM_LINE.test(line) || MEMORY_LABEL.test(line.replace(/[*_`~]/g, ''))
export function hasDraftSource(line: string): boolean {
  if (systemLine(line) || SOURCE_TOKEN.test(line)) return true
  for (const m of line.matchAll(/\S+/g)) {
    if (bareSite(m[0], sourceContext(line.slice(Math.max(0, m.index - 40), m.index)))) return true
  }
  return false
}
const clean = (s: string, max: number, prose = false, offer = false) => s.replace(/\S+/g, (word, at) =>
  SOURCE_TOKEN.test(word) || (prose && bareSite(word, sourceContext(s.slice(Math.max(0, at - 40), at)), offer && s.trim() === word)) ? '' : word)
  .split(/\r\n?|\n/).map(line => prose ? shouty(line) : line).filter(line => !systemLine(line)).join(' ')
  .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').replace(/^[\s:;,.-]+/, '').trim().slice(0, max)
// Cut quoted prose at a sentence end when one fits the word budget, so a fragment never dangles
// mid-clause in the draft ("...founders who have sold."). Only when no sentence end fits does it
// fall back to a word-boundary cut with an ellipsis, which the caller strips with the trailing dots.
// A period that closes a title or abbreviation (Dr., Inc., St.) is not a sentence end, so the cut
// never strands "under the direction of Dr." mid-thought; with no real sentence end left in the
// budget the cutter falls back to its word-boundary cut.
const NOT_SENTENCE_END = /(?:^|[\s(])(?:dr|mr|mrs|ms|prof|sr|jr|st|vs|etc|e\.g|i\.e|inc|ltd|corp|co|dept|univ|ave|blvd|fig|no|vol|approx|mt|ft)\.$/i
const cutProse = (s: string, maxWords: number): string => {
  const w = s.split(/\s+/).filter(Boolean)
  if (w.length <= maxWords) return s
  const budget = w.slice(0, maxWords).join(' ')
  const ends = [...budget.matchAll(/[.!?](?=\s|$)/g)].map(m => m.index!)
  for (let i = ends.length - 1; i >= 0; i--) {
    const end = ends[i]
    if (end <= budget.length * 0.4) break
    if (NOT_SENTENCE_END.test(budget.slice(0, end + 1))) continue
    return budget.slice(0, end + 1).trim()
  }
  return `${budget}...`
}
const lowerFirst = (s: string) => /^[A-Z](?:[a-z]|\s|$)/.test(s) && !/^\S+\.\p{L}/u.test(s) ? s[0].toLowerCase() + s.slice(1) : s
// lowerFirst softens a quoted sentence that starts mid-thought, but it must never lowercase the
// company's own name ("Peerbound announced..." must not become "peerbound announced...").
const lowerFirstSafe = (s: string, company: string): string => {
  const word = (t: string) => (t.split(/[\s,]+/)[0] ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
  const first = word(s)
  return first && first === word(company) ? s : lowerFirst(s)
}

// Offer lines that open with a verb read as "we <verb> ..."; a noun phrase forced into that frame reads
// broken ("we sales prospecting software"), so only a known offer verb takes the verb frame. The set
// holds base forms only (Qodo): a third-person opener ("Helps sales teams...") is recognised by
// stripping its s/es suffix back to a base form in the set, and the base form is what follows "we" —
// never "we helps".
const OFFER_VERBS = new Set(('find help build make create sell provide deliver run grow automate connect turn give write design develop launch manage book source generate convert capture track simplify power enable bring get take keep cut boost drive handle serve support offer supply produce craft match reach close fill hire').split(' '))
const baseVerb = (w: string): string | null => {
  if (OFFER_VERBS.has(w)) return w
  if (w.endsWith('es') && OFFER_VERBS.has(w.slice(0, -2))) return w.slice(0, -2)
  if (w.endsWith('s') && OFFER_VERBS.has(w.slice(0, -1))) return w.slice(0, -1)
  return null
}

// A legacy workspace may still show the product name instead of the
// seller's business. The sender footer supplies their saved identity.
export function visibleSellerName(businessName: string): string {
  const name = businessName.trim()
  return /^dazl$/i.test(name) ? '' : name
}

// The stored offer is a profile line, not a sentence. Frame it without adding claims:
// "we ..." stays a we-sentence; a verb-led line becomes "we <verb> ..."; anything else is something the
// seller offers ("we offer <line>").
function offerSentence(name: string, offer: string): string {
  const o = cutProse(offer, 35).replace(/\.+$/, '')
  if (!name) {
    if (/^we\b/i.test(o)) return `${o}.`
    if (/^(a|an|the)\b/i.test(o)) return `We offer ${lowerFirst(o)}.`
    const [firstRaw, ...rest] = o.split(' ')
    const base = baseVerb((firstRaw ?? '').toLowerCase().replace(/[^a-z]/g, ''))
    return base ? `We ${base}${rest.length ? ` ${rest.join(' ')}` : ''}.` : `We offer ${lowerFirst(o)}.`
  }
  if (/^we\b/i.test(o)) return `At ${name}, ${lowerFirst(o)}.`
  if (/^(a|an|the)\b/i.test(o)) return `At ${name}, we offer ${lowerFirst(o)}.`
  const [firstRaw, ...rest] = o.split(' ')
  const base = baseVerb((firstRaw ?? '').toLowerCase().replace(/[^a-z]/g, ''))
  if (base) return `At ${name}, we ${base}${rest.length ? ` ${rest.join(' ')}` : ''}.`
  return `At ${name}, we offer ${lowerFirst(o)}.`
}

// A legacy profile may label the seller's own offer. Strip only that heading.
export function withoutSellerHeading(name: string, positioning: string): string {
  const heading = `about ${name.trim().toLowerCase()}:`
  const profile = positioning.trimStart()
  return profile.toLowerCase().startsWith(heading) ? profile.slice(heading.length).trimStart() : profile
}

export function composeDraftCopy(lead: DraftCopyLead, businessName: string, positioning = ''): { subject: string; body: string } {
  const name = clean(businessName, 150)
  if (!name) throw new DraftCopyError('seller_context_required')
  const seller = visibleSellerName(name)
  const offer = clean(withoutSellerHeading(name, positioning), 600, true, true)
  if (!offer) throw new DraftCopyError('seller_offer_required')
  const contactName = clean(lead.name ?? '', 150)
  const who = followupName(contactName)
  const company = lead.company ? clean(lead.company, 150) : ''
  // Only the machine-checked source excerpt supports a factual opener.
  const evidence = {
    evidence_excerpt: lead.evidence_excerpt ?? null,
    confidence: lead.confidence ?? null,
    human_confirmed_at: lead.human_confirmed_at ?? null,
  }
  const excerpt = !lead.review_reason && evidenceStateOf(evidence) === 'machine' ? evidence.evidence_excerpt ?? '' : ''
  // Never turn a truncated clause into an assertion. Allow room to detect
  // truncation even when the excerpt is a single long token.
  // A page's display dateline is never event proof. Remove it before
  // composing, even if the result is a complete sentence or a short name.
  const raw = clean(excerpt, 450, true)
    .replace(/^(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{2}-\d{2})(?:\s*[,|:–—-])?(?:\s+|$)/i, '')
  const short = raw.length <= 400 && raw.split(/\s+/).length <= 40
  const budget = raw.slice(0, 400).split(/\s+/).slice(0, 40).join(' ')
  const end = short ? undefined : [...budget.matchAll(/[.!?](?=\s|$)/g)].find(m =>
    !NOT_SENTENCE_END.test(budget.slice(0, m.index! + 1)) && /\s/.test(raw[m.index! + 1] ?? ''))
  const sentence = short ? raw : end ? budget.slice(0, end.index! + 1) : ''
  const seen = sentence.includes('?') ? '' : sentence.replace(/[.!]+$/, '')
  // Publishers often omit a legal suffix. Compare whole name tokens, never
  // turn a planned action in an abbreviated headline into an assertion.
  const nameTokens = (s: string) => s.toLowerCase().replace(/\./g, '').match(/[\p{L}\p{N}]+/gu) ?? []
  const subject = nameTokens(/^(.+?)\s+to\s+\p{L}/iu.exec(raw)?.[1] ?? '')
  const business = nameTokens(company)
  const headline = subject.length > 0 && subject.every((token, i) => business[i] === token)
  const signalDay = raw && lead.event_date && eventDayVerified(lead)
    ? new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(lead.event_date))
    : null
  // A company name's first word is not proof of a sentence: "Staff Partners"
  // and a "Staff Accountant" title share it. Require a real predicate after the
  // full company name (or its abbreviated first-word subject) before clause copy.
  const firstWord = (t: string) => (t.match(/[\p{L}\p{N}]+/u)?.[0] ?? '').toLowerCase()
  const statementVerb = /^(?:is|are|was|were|has|have|announced|posted|opened|seeks|seek|hired|hires|recruits|plans|will|added|expanded)\b/i
  const afterSubject = company && seen.toLowerCase().startsWith(company.toLowerCase())
    ? seen.slice(company.length).trim()
    : seen.replace(/^[\p{L}\p{N}]+[\s,]*/u, '')
  const companyStatement = !!company && firstWord(seen) === firstWord(company) && statementVerb.test(afterSubject)
  const postingLine = !!seen && !companyStatement && isHiringTrigger(lead.signal ?? '', lead.signal_kind ?? null)
  // Role fragments can be named after "posting for". Recruitment prose cannot:
  // "for Join our team..." is another broken sentence. Fall back to the verified
  // posting itself rather than inventing a title or claiming it is still open.
  const roleFragment = seen.split(/\s+/).length <= 20 && !/[.!?]/.test(seen)
    && !/\b(?:is|are|was|were|has|have|we|you|our|your|join|looking|seeking)\b/i.test(seen)
  const opener = raw && company && lead.signal_kind === 'news' && !sentence.includes('?') && (headline || !seen)
    ? `I saw the ${signalDay ? signalDay + ' ' : ''}news about ${company.replace(/\.+$/, '')}.`
    : !seen || headline
      ? `I came across ${company || 'your company'} and thought it was worth writing directly.`
    : postingLine
      ? `I saw your job posting${roleFragment ? ` for ${seen}` : ''}${signalDay ? `, dated ${signalDay}` : ''}.`
    : signalDay
      ? `I saw that on ${signalDay}, ${company && seen.startsWith(company) ? seen : lowerFirstSafe(seen, company)}.`
      : company && seen.startsWith(company)
        ? `I saw ${seen}.`
        : `I saw that ${lowerFirstSafe(seen, company)}.`
  return {
    subject: `Quick question for ${company || contactName || 'you'}`.slice(0, 150),
    body: `Hi ${who},\n\n${opener}\n\n${offerSentence(seller, offer)}\n\nOpen to a quick chat?\n\nThanks,${seller ? `\n${seller}` : ''}`,
  }
}

// A reply already has context. Don't introduce a new claim from the search
// signal, paste the source URL, or guess that the recipient needs the offer.
export function followupName(name: string | null | undefined): string {
  const first = clean(name ?? '', 150).split(' ')[0]
  return /^[\p{L}][\p{L}\p{M}'’.-]{0,48}$/u.test(first) ? first : 'there'
}

export function composeFollowupCopy(name: string | null, replied: boolean, last: boolean, bookingUrl?: string | null): string {
  const opening = replied ? 'Thanks for getting back to me.' : 'A quick follow-up on my earlier note.'
  const message = last
    ? "Last note from me. If this isn't a priority right now, no problem. I won't follow up again."
    : `${opening} Would a short call this week make sense?`
  const book = bookingUrl ? `\n\nYou can grab a time here: ${bookingUrl}` : ''
  return `Hi ${followupName(name)},\n\n${message}${book}\n\nThanks,`
}
