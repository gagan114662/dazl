// The grounding check every machine-written draft passes before it is stored or sent: first touch, rewrite and both
// follow-up kinds. A draft may state only what the lead's stored, checked evidence and the seller's own offer support.
//
//   placeholder         an unfilled slot reached the text ("[Name]", "{{company}}", "<first name>", "FIRST_NAME")
//   evidence_not_cited  the lead has checked evidence and the draft does not refer to it in its own words (a generic
//                       "saw your news" cites nothing)
//   offer_not_cited     the draft does not say what the seller offers, in the seller's own words
//   unsupported_number  a figure (count, amount, percentage, year) that appears in neither the evidence nor the seller's
//                       own context: an invented fact
//   unsupported_link    a link other than the ones the caller allows (the seller's booking link, the lead's source page)
//
// Pure and lexical on purpose: no model call, no list of industries, places or job titles. It compares the draft's words
// with the words actually stored, in any language or script. It is a floor, not a fact checker: it cannot prove a
// sentence true, only that the draft is tied to this lead's evidence and this seller's offer and adds no figure or link
// of its own. A draft that fails is discarded and the template (built from the same stored words) stays.
export type GroundingIssue = 'placeholder' | 'evidence_not_cited' | 'offer_not_cited' | 'unsupported_number' | 'unsupported_link'

export interface GroundingContext {
  evidence: string                                  // the lead's checked evidence; '' when there is none to cite
  offer: string                                     // what the seller offers, as the seller wrote it; '' when unknown
  sellerName?: string | null
  company?: string | null
  contactName?: string | null
  allowedUrls?: (string | null | undefined)[]       // links the draft may carry
  support?: (string | null | undefined)[]           // other stored text a figure may come from (a verified date, seller settings)
  require?: { evidence?: boolean; offer?: boolean } // both default to true; a missing evidence or offer text is never required
}

const fold = (s: string) => s.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
// Scripts written without spaces between words: compared by character pairs instead of words.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u
// A pair of hiragana alone is grammar, not content.
const CONTENT_PAIR = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Thai}]/u
// Words that tie a draft to nothing: function words and the vocabulary of any sales note. Sharing them with the
// evidence or the offer is not a reference to either.
const COMMON = new Set(('that this with from have has had your yours you our ours their theirs they them were been will would could should about into than then also there here what when which while where more most some such very just over only both each other these those after before because being does doing make made many much well work works team teams company companies business businesses help helps helping offer offers offering service services need needs like call chat quick short time week email note thanks hello question open worth today recent recently news saw seen noticed came across reported').split(' '))

function terms(text: string, drop: Set<string> = new Set()): Set<string> {
  const out = new Set<string>()
  for (const w of fold(text).match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (UNSPACED.test(w)) { for (let i = 0; i + 1 < w.length; i++) { const pair = w.slice(i, i + 2); if (CONTENT_PAIR.test(pair)) out.add(pair) } continue }
    if (/^\d+$/.test(w)) { if (w.length >= 2) out.add(w); continue }
    if (w.length >= 4 && !COMMON.has(w) && !drop.has(w)) out.add(w)
  }
  return out
}
// The same word in another form: equal, a short suffix apart (hire / hires, ramp / ramps), or two longer words sharing
// their first five letters (expanding / expansion). Figures match only exactly.
function sameTerm(a: string, b: string): boolean {
  if (a === b) return true
  if (/^\d/.test(a) || /^\d/.test(b) || UNSPACED.test(a) || UNSPACED.test(b)) return false
  const [s, l] = a.length <= b.length ? [a, b] : [b, a]
  if (l.startsWith(s) && l.length - s.length <= 3) return true
  return s.length >= 6 && s.slice(0, 5) === l.slice(0, 5)
}
function cited(source: Set<string>, draft: Set<string>): number {
  let n = 0
  for (const t of source) { for (const d of draft) if (sameTerm(t, d)) { n++; break } }
  return n
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+|\bwww\.[^\s<>"')\]]+/gi
const bareUrl = (u: string) => u.replace(/[.,;:!?]+$/, '').replace(/\/+$/, '').toLowerCase()
const SLOTS = [/\[[^\]\n]{1,60}\]/g, /\{\{[^}\n]{0,60}\}\}/g, /\$?\{[A-Za-z_][\w .-]{0,40}\}/g, /<[A-Za-z_][^<>\n]{0,40}>/g, /%[A-Za-z_]{2,30}%/g,
  /\b(?:FIRST|LAST|FULL|YOUR|COMPANY|CONTACT|SENDER|RECIPIENT)[_ ](?:NAME|COMPANY|TITLE)\b/g, /\blorem ipsum\b/gi, /\b(?:TBD|TODO|XX+)\b/g]
// The length of the call being asked for is the seller's ask, not a claim about anyone.
const ASK_LENGTH = /\b\d{1,3}\s*-?\s*(?:min|mins|minute|minutes)\b/gi
const figures = (text: string): string[] => (fold(text).match(/\d+(?:[.,]\d+)*/g) ?? []).map(n => n.replace(/[.,]/g, ''))

export function groundingIssues(draft: { subject?: string | null; body: string }, ctx: GroundingContext): GroundingIssue[] {
  const text = `${draft.subject ?? ''}\n${draft.body}`
  const issues: GroundingIssue[] = []
  const allowed = (ctx.allowedUrls ?? []).filter((u): u is string => !!u)
  const stored = [ctx.evidence, ctx.offer, ctx.sellerName, ctx.company, ctx.contactName, ...allowed, ...(ctx.support ?? [])].filter((s): s is string => !!s)

  // A bracketed phrase the stored words themselves carry is a quotation, not an unfilled slot.
  const quoted = stored.join('\n')
  if (SLOTS.some(re => (text.match(re) ?? []).some(m => !quoted.includes(m)))) issues.push('placeholder')

  const names = terms(`${ctx.company ?? ''} ${ctx.contactName ?? ''}`)
  const draftTerms = terms(text)
  if (ctx.require?.evidence !== false && ctx.evidence.trim()) {
    // Naming the company or the person is not citing what was found about them.
    const ev = terms(ctx.evidence, names)
    if (ev.size && cited(ev, draftTerms) < Math.min(2, ev.size)) issues.push('evidence_not_cited')
  }
  if (ctx.require?.offer !== false && ctx.offer.trim()) {
    // The signature is not the offer: the seller's name alone does not say what is sold.
    const own = terms(ctx.offer, terms(ctx.sellerName ?? ''))
    if (own.size && cited(own, draftTerms) < Math.min(2, own.size)) issues.push('offer_not_cited')
  }

  const allowedBare = new Set(allowed.map(bareUrl))
  const links = text.match(URL_RE) ?? []
  if (links.some(u => !allowedBare.has(bareUrl(u)))) issues.push('unsupported_link')

  const known = new Set(stored.flatMap(figures))
  const claims = figures(text.replace(URL_RE, ' ').replace(ASK_LENGTH, ' '))
  if (claims.some(n => !known.has(n))) issues.push('unsupported_number')
  return issues
}
