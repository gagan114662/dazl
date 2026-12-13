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
import { eventDayVerified, isHiringTrigger } from '../scan/scoreboard.ts'
import { evidenceStateOf } from './evidence-state.ts'
import type { GroundingContext } from './draft-grounding.ts'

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
const SYSTEM_LINE = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b|\b(?:HTTP(?:\/\d(?:\.\d)?)?\s+|(?:status|error)\s*[:=]\s*)[1-5]\d\d\b|[{}]|^\s*\[\s*["\d\]]|saved excerpt|contact address published|^\s*about [^:]+:/i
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
const clean = (s: string, max: number, prose = false) => s.replace(/https?:\/\/\S+/gi, ' ').replace(/\bwww\.\S+/gi, ' ')
  .split(/\r\n?|\n/).map(line => prose ? shouty(line) : line).filter(line => !SYSTEM_LINE.test(line)).join(' ')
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
const lowerFirst = (s: string) => /^[A-Z](?:[a-z]|\s|$)/.test(s) ? s[0].toLowerCase() + s.slice(1) : s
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

// The stored offer is a profile line, not a sentence. Frame it without adding claims:
// "we ..." stays a we-sentence; a verb-led line becomes "we <verb> ..."; anything else is something the
// seller offers ("we offer <line>").
function offerSentence(name: string, offer: string): string {
  const o = cutProse(offer, 35).replace(/\.+$/, '')
  // Dazl is the software the customer used, not the customer's business. Old workspaces may still carry
  // it as their account name; in that case lead with the business description they actually typed.
  if (!name || /^dazl$/i.test(name)) {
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

// The evidence a draft may state about a lead: the excerpt dazl found on the cited page (machine-checked), and only while
// the lead is not held for review. A lead the person confirmed themselves, a lead under review and a lead with no stored
// excerpt have none: their drafts state nothing about the lead. One rule for the first draft, the AI rewrite and every
// follow-up (and for the grounding check, lib/outreach/draft-grounding.ts), so none of them can state more than another.
export function supportedEvidence(lead: DraftCopyLead): string {
  const evidence = {
    evidence_excerpt: lead.evidence_excerpt ?? null,
    confidence: lead.confidence ?? null,
    human_confirmed_at: lead.human_confirmed_at ?? null,
  }
  const excerpt = !lead.review_reason && evidenceStateOf(evidence) === 'machine' ? evidence.evidence_excerpt ?? '' : ''
  return clean(excerpt, 400, true)
}
// The seller's offer as a draft may state it: the stored line with any legacy heading, link and diagnostic line removed.
export function supportedOffer(businessName: string, positioning = ''): string {
  const heading = `about ${clean(businessName, 150).toLowerCase()}:`
  const profile = positioning.trimStart()
  return clean(profile.toLowerCase().startsWith(heading) ? profile.slice(heading.length) : profile, 600, true)
}
const signalDayOf = (lead: DraftCopyLead): string | null => lead.event_date && eventDayVerified(lead)
  ? new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(lead.event_date))
  : null
// What a machine-written draft for this lead is checked against (groundingIssues): the same evidence and offer the
// composer below writes from, plus the stored words a figure may come from.
export function draftGroundingContext(lead: DraftCopyLead, businessName: string, positioning = '', extra: { allowedUrls?: (string | null | undefined)[]; support?: (string | null | undefined)[] } = {}): GroundingContext {
  const evidence = supportedEvidence(lead)
  return {
    evidence, offer: supportedOffer(businessName, positioning),
    sellerName: clean(businessName, 150), company: lead.company ?? '', contactName: lead.name ?? '',
    allowedUrls: extra.allowedUrls ?? [],
    support: [evidence ? signalDayOf(lead) : null, ...(extra.support ?? [])],
  }
}

// The one sentence that refers to the lead's evidence, in plain words; '' when there is none to cite.
function evidenceSentence(lead: DraftCopyLead): string {
  const company = lead.company ? clean(lead.company, 150) : ''
  // Only the machine-checked source excerpt supports a factual opener.
  const seen = cutProse(supportedEvidence(lead), 40).replace(/\.+$/, '')
  if (!seen) return ''
  const signalDay = signalDayOf(lead)
  // A company name's first word is not proof of a sentence: "Staff Partners"
  // and a "Staff Accountant" title share it. Require a real predicate after the
  // full company name (or its abbreviated first-word subject) before clause copy.
  const firstWord = (t: string) => (t.match(/[\p{L}\p{N}]+/u)?.[0] ?? '').toLowerCase()
  const statementVerb = /^(?:is|are|was|were|has|have|announced|posted|opened|seeks|seek|hired|hires|recruits|plans|will|added|expanded)\b/i
  const afterSubject = company && seen.toLowerCase().startsWith(company.toLowerCase())
    ? seen.slice(company.length).trim()
    : seen.replace(/^[\p{L}\p{N}]+[\s,]*/u, '')
  const companyStatement = !!company && firstWord(seen) === firstWord(company) && statementVerb.test(afterSubject)
  const postingLine = !companyStatement && isHiringTrigger(lead.signal ?? '', lead.signal_kind ?? null)
  // Role fragments can be named after "posting for". Recruitment prose cannot:
  // "for Join our team..." is another broken sentence. Fall back to the verified
  // posting itself rather than inventing a title or claiming it is still open.
  const roleFragment = seen.split(/\s+/).length <= 20 && !/[.!?]/.test(seen)
    && !/\b(?:is|are|was|were|has|have|we|you|our|your|join|looking|seeking)\b/i.test(seen)
  return postingLine
    ? `I saw your job posting${roleFragment ? ` for ${seen}` : ''}${signalDay ? `, dated ${signalDay}` : ''}.`
    : signalDay
      ? `I saw that on ${signalDay}, ${company && seen.startsWith(company) ? seen : lowerFirstSafe(seen, company)}.`
      : company && seen.startsWith(company)
        ? `I saw ${seen}.`
        : `I saw that ${lowerFirstSafe(seen, company)}.`
}

export function composeDraftCopy(lead: DraftCopyLead, businessName: string, positioning = ''): { subject: string; body: string } {
  const name = clean(businessName, 150)
  if (!name) throw new DraftCopyError('seller_context_required')
  // A legacy profile may label the seller's own offer. Strip that heading only from
  // the offer input, then apply the same diagnostic filter to the remaining text.
  const offer = supportedOffer(name, positioning)
  if (!offer) throw new DraftCopyError('seller_offer_required')
  const contactName = clean(lead.name ?? '', 150)
  const who = contactName.split(' ')[0] || 'there'
  const company = lead.company ? clean(lead.company, 150) : ''
  const opener = evidenceSentence(lead) || `I came across ${company || 'your company'} and thought it was worth writing directly.`
  return {
    subject: `Quick question for ${company || contactName || 'you'}`.slice(0, 150),
    body: `Hi ${who},\n\n${opener}\n\n${offerSentence(name, offer)}\n\nOpen to a quick chat?\n\nThanks,${/^dazl$/i.test(name) ? '' : `\n${name}`}`,
  }
}

// A follow-up, written from the same two stored things as the first draft: the lead's checked evidence, in plain words,
// and the seller's own offer as a sentence. Nothing else is said about the lead and nothing is promised (no examples,
// results or material the seller never wrote down). With no evidence it names no signal; with no offer it states none.
// No link except the seller's own booking link. The sender footer is added at send time.
//   cold:    nobody answered the first email (sequence steps)      reply: they answered with interest, then went quiet
//   nudge:   the first follow-up                                    last:  the final one, and it says so
export type FollowupKind = 'cold_nudge' | 'cold_last' | 'reply_nudge' | 'reply_last'
export function composeFollowupCopy(kind: FollowupKind, lead: DraftCopyLead, businessName: string, positioning = '', bookingUrl?: string | null): string {
  const name = clean(businessName, 150)
  const offer = supportedOffer(name, positioning)
  const who = clean(lead.name ?? '', 150).split(' ')[0] || 'there'
  const saw = evidenceSentence(lead)
  const lead_in = {
    cold_nudge: 'A quick follow-up on my earlier note.',
    cold_last: 'Last note from me on this.',
    reply_nudge: 'Thanks for getting back to me. Following up in case my reply got buried.',
    reply_last: 'Last note from me on this.',
  }[kind]
  const ask = kind === 'cold_nudge' || kind === 'reply_nudge'
    ? 'Would a short call make sense?'
    : "If it isn't a priority right now, no problem, and I won't follow up again."
  const book = bookingUrl ? `\n\nYou can grab a time here: ${bookingUrl}` : ''
  return `Hi ${who},\n\n${lead_in}${saw ? ` ${saw}` : ''}${offer ? `\n\n${offerSentence(name, offer)}` : ''}\n\n${ask}${book}\n\nThanks,`
}
