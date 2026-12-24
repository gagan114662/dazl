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
import { isDiscoveryHiringLead } from '../scan/timing-proof.ts'
import { MAX_OFFER } from '../scan/play-offer-text.ts'
import { registrable } from '../verifier/text.ts'
import { isGenericInbox, nameBound } from './generic-inbox.ts'

export interface DraftCopyLead {
  name?: string | null
  company?: string | null
  signal?: string | null
  source_url?: string | null
  evidence_excerpt?: string | null
  confidence?: number | null
  human_confirmed_at?: number | null
  review_reason?: string | null
  event_date?: string | null
  event_date_proof?: string | null
  signal_kind?: string | null
  company_domain?: string | null
  // The qualify step's deciding sentence and the page it was read on (lib/outreach/service.ts fitSentence).
  fit_quote?: string | null
  fit_url?: string | null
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
// A page's dateline before its first sentence: "October 30, 2025 - ", "Sept. 4, 2025 - ", "Thursday, October 30th, 2025 ", and in a
// press release the place first ("LEEDS, UK, October 30 2025 – ", "Leeds, England | October 30, 2025 ") or after ("October 30, 2025
// (Leeds) - "). It is never event proof.
const DAY = `(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}|\\d{4}-\\d{2}-\\d{2})`
const BARE_DAY = new RegExp(`^${DAY}(?:\\s*[,|:–—-])?(?:\\s+|$)`, 'i')
const DAY_LINE = new RegExp(`^(?:(?:mon|tues|wednes|thurs|fri|satur|sun)day,?\\s+)?${DAY}(?:\\s*\\([^()]{1,60}\\))?(?:\\s*[,|:–—-])?(?:\\s+|$)`, 'i')
// No i flag: under it \p{Lu} also matches lower case.
const PLACE_LINE = /^\p{Lu}[\p{L}.'’-]*(?: \p{Lu}[\p{L}.'’-]*){0,3}(?:, \p{Lu}[\p{L}.]*(?: \p{Lu}[\p{L}.]*){0,2})?\s*[,|]\s*/u
const TRAILING_DAY = new RegExp(`(?<=[.!?])\\s+${DAY}\\.?$`, 'i')
// A day the told line gives the event itself ("held its meeting on October 29", "on 29 October 2025"): the opener then adds no day of
// its own, since the saved event day can differ from it. A street named after a month ("on 12 May Street") is no day.
const MONTH = '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'
const WEEKDAY = '(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day'
const OWN_DAY = new RegExp(`\\bon (?:${WEEKDAY},? )?(?:${MONTH}\\.? \\d{1,2}(?:st|nd|rd|th)?\\b|(?:the )?\\d{1,2}(?:st|nd|rd|th)? (?:of )?${MONTH}\\b|\\d{4}-\\d{2}-\\d{2}\\b|\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}\\b)(?!\\.? (?:Road|Rd|Street|St|Avenue|Ave|Lane|Drive|Way|Place|Close|Court|Square|Boulevard)\\b)`, 'u')
// "On Tuesday" or "on the 29th" names a day only beside the page's own date, and an email read weeks later would point it at another
// day: such a line is dated by its source instead. An ordinal followed by more words ("on the 3rd floor") is no day.
const RELATIVE_DAY = new RegExp(`\\bon (?:${WEEKDAY}\\b|the \\d{1,2}(?:st|nd|rd|th)(?=[.,;:!?]|$))`, 'u')
function withoutDateline(line: string): string {
  const place = PLACE_LINE.exec(line)?.[0] ?? ''
  const day = DAY_LINE.exec(line.slice(place.length))
  return day ? line.slice(place.length + day[0].length) : line
}
const lowerFirst = (s: string) => /^[A-Z](?:[a-z]|\s|$)/.test(s) && !/^\S+\.\p{L}/u.test(s) ? s[0].toLowerCase() + s.slice(1) : s
// lowerFirst softens a quoted sentence that starts mid-thought, but it must never lowercase the
// company's own name ("Peerbound announced..." must not become "peerbound announced...").
const lowerFirstSafe = (s: string, company: string): string => {
  const word = (t: string) => (t.split(/[\s,]+/)[0] ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
  const first = word(s)
  return first && first === word(company) ? s : lowerFirst(s)
}

// Only a line that is itself a statement about the company may follow "I saw that". Publishers' headlines ("X Opens
// Second Office"), headings, menu text and lines in the publisher's own voice ("we", "our") are not; those are referred
// to by day instead. The test is the line's grammar: the company's name (or "the company"), then at once a finite verb in
// lower case. Returns that verb, or ''. When in doubt it returns '': the opener then says less, never something broken.
// Three irregular past forms count only in the shape that names an event: "held a/its ...", "struck a deal", "broke ground". "Saw",
// "found", "met", "drew" and the rest say as often what the company is ("met strict standards") or bad news ("saw staff numbers fall").
const FINITE = '(?:is|are|was|were|has|have|had|will|won|began|grew|built|bought|sold|took|made|got|led|said|set|became|chose|hit|cut|put|brought|held(?= (?:an?|its|their|the) )|struck(?= an? )|broke(?= ground\\b)|\\p{Ll}{2,}(?<!e)ed)'
// A press release says "X today announced ..."; where the line is told back the word goes, since the email gives the day itself.
const PREDICATE = new RegExp(`^(?:(?:also|just|today|\\p{Ll}+ly) )?(${FINITE})\\b`, 'u')
const PLAIN_PREDICATE = new RegExp(`^(?:(?:also|just|\\p{Ll}+ly) )?(${FINITE})\\b`, 'u')
const OTHER_VOICE = /(?<![\p{L}\p{N}])(?:[Ww]e|[Oo]urs?|us|[Mm]y|[Yy]ours?|[Yy]ou|I(?:['’]m|['’]ve| am| have| was))(?![\p{L}\p{N}])/u
const LEGAL_SUFFIX = new Set('inc incorporated ltd limited llc llp lp plc corp corporation co company gmbh ag sa sas bv nv ab pty pte'.split(' '))
const nameWord = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
// The letters a short form of the name is made of: "Cedar Tree House" is CTH, and also CH without its small words.
const initials = (company: string): string[] => {
  const w = company.split(/\s+/).filter(x => /^\p{L}/u.test(x))
  const all = w.map(x => x[0]).join(''), main = w.filter(x => !/^(?:of|the|and|for|to|in|on|at|&)$/i.test(x)).map(x => x[0]).join('')
  return [all, main].filter(x => x.length >= 2).map(x => x.toLowerCase())
}
// "X named best studio", "X awarded £2m contract", "X acquired by Y", "X selected to supply ..." are passive headlines with the "was" left out.
const PASSIVE_HEADLINE = /^(?:(?:named|awarded|selected|shortlisted|crowned|ranked|recogni[sz]ed|nominated)\b|(?:\p{L}+ed|hit|built|bought|sold|chosen|set) (?:by|as|among|for|of|over|at)\b|(?:sold|set|chosen) to\b|\p{L}+ed to (?!(?:an?|the|its|their)\b)\p{Ll})/u
// plain leaves out "The", brackets, asides with commas and "today": a line found only through them must end its sentence (`plain` in
// composeDraftCopy).
// describing also takes what the company is or does ("X is a ...", "X offers ..."), which is never told back as news.
function statementVerb(line: string, company: string, plain = false, describing = false): string {
  const words = line.split(/\s+/).filter(Boolean)
  const name = company.split(/\s+/).map(nameWord).filter(Boolean)
  while (name.length > 1 && LEGAL_SUFFIX.has(name.at(-1)!)) name.pop()
  // The name may follow where the company is ("Leeds-based X opened ..."); a publisher may shorten it ("IBM" for "IBM Canada").
  let at = -1, end = -1
  // "The Cedar Studio Board will ..." names it too.
  const before = /-based$/i.test(words[0] ?? '') ? 3 : !plain && nameWord(words[0] ?? '') === 'the' && name[0] !== 'the' ? 1 : 0
  // "&" in a name ("Cedar & Pine") is no word of it, in the line as in the company name; in a line about a company without one,
  // "Cedar & Pine" may be two companies.
  const amp = company.split(/\s+/).includes('&')
  const fullName = (i: number): number => {
    let j = i
    for (const w of name) { while (amp && words[j] === '&') j++; if (nameWord(words[j] ?? '') !== w) return -1; j++ }
    return j
  }
  for (let i = 0; i <= before && name.length && at < 0; i++) { const e = fullName(i); if (e >= 0) { at = i; end = e } }
  if (at < 0 && name.length && nameWord(words[0] ?? '') === name[0]) { at = 0; end = 1; while (end < name.length && nameWord(words[end] ?? '') === name[end]) end++ }
  if (at < 0 && /^(?:the|this) (?:company|firm|business|team|group|practice|agency|studio|clinic)\b/i.test(line)) { at = 0; end = 2 }
  if (at < 0) return ''
  while (end < words.length && LEGAL_SUFFIX.has(nameWord(words[end]))) end++
  // "X (XYZ) opened ...", and "X Iron Works (X) opened ..." where the bracket a few words on gives the name again or its short form:
  // the words up to the bracket are the company's full name, not another company.
  const shut = (k: number) => { for (let j = k; j < Math.min(words.length, k + 4); j++) if (/\)[,;]?$/.test(words[j])) return j + 1; return -1 }
  if (!plain && /^\(/.test(words[end] ?? '') && shut(end) > 0) end = shut(end)
  else if (!plain) {
    const same = (w: string) => { const n = nameWord(w); return n === name.join('') || initials(company).includes(n) }
    for (let k = end + 1; k <= end + 4 && k < words.length && /^\p{Lu}/u.test(words[k - 1]); k++) {
      const bracket = /^\(([^()\s]+)\)[,;]?$/u.exec(words[k])
      if (bracket && same(bracket[1])) { end = k + 1; break }
    }
  }
  const rest = words.slice(end).join(' ')
  if (OTHER_VOICE.test(`${words.slice(0, at).join(' ')} ${rest}`) || /[|•·]|\s[-–—]\s*$/.test(line)) return ''
  if (PASSIVE_HEADLINE.test(rest)) return ''
  // "X, a design firm, opened ...", "X, a charity for children, youth and families, is opening ...". Further name words after the name
  // ("X Hospitality opened ...") may be another company.
  const predicate = describing ? DESCRIBING : plain ? PLAIN_PREDICATE : PREDICATE
  let said = predicate.exec(rest)
  if (!said && /,$/.test(words[end - 1])) {
    if (plain) said = PLAIN_PREDICATE.exec(/^[^,]{1,80}, (.+)$/.exec(rest)?.[1] ?? '')
    else for (const m of rest.slice(0, 160).matchAll(/, /g)) if ((said = predicate.exec(rest.slice(m.index + 2)))) break
  }
  return said && (describing || !describesCompany(said[1], said.input.slice(said[0].length))) ? said[1] : ''
}
// A news page often runs its headline into its first sentence with no stop between them: "Cedar Studio Opens Leeds Office Cedar Studio
// today opened ...", "Studio Opens in Leeds … CS is opening ...", "Council Meets at Town Hall Today, Cedar Studio hosted ...". The
// sentence starts where the company is named again after a headline, a run of title-case words and small words with no sentence end
// in it that does not end on "and", "with" or the like, so "Leeds Council and Cedar Studio opened ..." never loses who else did it. A
// short form at that point is not read as the company: the headline may name another body by the same letters.
const HEAD_WORD = /^(?:[\p{Lu}\p{N}$£€#…][^()]*$|(?:a|an|the|of|to|for|at|in|on|by|and|or|&|[-–—])$)/u
const OPEN_END = /^(?:a|an|the|of|to|for|at|in|on|by|and|or|&|with|from|[-–—])$/i
const OPEN_END_WORD = /(?:^|\s)(?:a|an|the|of|to|for|at|in|on|by|and|or|&|with|from|as|that|which|its|their|his|her|is|are|was|were|has|have|will|be|[-–—])$/i
function afterHeadline(line: string, company: string): string {
  if (!company || statementVerb(line, company)) return line
  const words = line.split(' ')
  for (let i = 2; i < Math.min(words.length - 1, 20); i++) {
    const last = words[i - 1]
    if (!HEAD_WORD.test(last) || /[.!?:;,]$/.test(last.replace(/(?:…|\.{3})$/u, ''))) return line
    if (OPEN_END.test(last)) continue
    const rest = words.slice(i).join(' ').replace(/^(?:…|\.{3})\s*/u, '').replace(/^Today,\s+(?=\p{Lu})/u, '')
    if (/[()]/.test(rest.split(' ')[0])) continue
    if (statementVerb(rest, company)) return rest
  }
  return line
}
// "X is a family-owned bakery", "X has served the town for 20 years", "X has the perfect room" and "X was founded on a simple
// belief" say what the company is, not what happened: repeated back to the company they read as flattery, not as a reason for
// writing. "is" or "are" stays only before what is going on, planned or new ("is hiring", "is to open", "is expected to open",
// "is now open", "is under new ownership"); "has" or "have" only before what was done ("has opened", "has been acquired") or
// something new ("has new owners"), and not before a way of working kept up over time ("has helped families since 1995")
// or a standing ("has become one of the town's best"); how it began stays out.
const ADVERB = '(?:(?:\\p{Ll}+ly|also|still|now|officially|currently|just|recently) ){0,2}'
const DESCRIBING_ING = '(?:(?:some|any|every|no)thing|leading|amazing|outstanding|interesting|exciting|welcoming|inviting|stunning|charming|caring|loving|thriving)'
const UNDER_WAY = new RegExp(`^\\s+${ADVERB}(?:(?!${DESCRIBING_ING}\\b)\\p{Ll}{2,}ing\\b|(?:expected|set|due|about|going|scheduled|slated|poised|planned) to\\b|to \\p{Ll}{2,}\\b|(?:proud|pleased|excited|delighted|thrilled|happy) to (?:announce|welcome|introduce|launch|open|unveil|share|celebrate|join|partner|expand)\\b|(?:now|officially) open\\b|now part of\\b|under new\\b|the new\\b|back (?:in|open)\\b)`, 'u')
const KEPT_UP = '(?:served|helped|provided|supported|offered|earned|maintained|worked|based|speciali[sz]ed|focused|dedicated|committed|remained|continued|prided|experienced|talented|skilled|qualified|licensed|certified|seasoned|devoted|trusted|renowned)'
const DONE = new RegExp(`^\\s+${ADVERB}(?:(?:been\\s+)?(?!${KEPT_UP}\\b)(?:\\p{Ll}{2,}ed|won|grown|begun|built|bought|sold|taken|made|got|gotten|led|set|chosen|hit|cut|put|brought|given|drawn|undergone|become(?! one of\\b)|broken|struck|found|spent|paid|risen|seen|gone|done|held|sent|met|written)|(?:a\\s+)?new)\\b`, 'u')
const OVER_TIME = /\b(?:for (?:(?:over|more than|nearly|almost|about|the past|the last) )?(?:\d+|\p{Ll}+) (?:years?|decades?|generations?)|for (?:years|decades|generations)|since (?:\d{4}|the \d{4}s))\b/u
const ORIGIN = /^\s+(?:\p{Ll}+ly )?(?:founded|established|born|built|started|formed|incorporated|created)\b/u
function describesCompany(verb: string, after: string): boolean {
  if (/^(?:is|are)$/.test(verb)) return !UNDER_WAY.test(after)
  if (/^(?:has|have)$/.test(verb)) return !DONE.test(after) || OVER_TIME.test(after)
  if (/^(?:was|were)$/.test(verb)) return ORIGIN.test(after)
  // "X, established in 1990, offers ...", "X founded in 1990 by two friends", "X began as a market stall".
  return /^(?:began|started|founded|established|formed|incorporated)$/.test(verb) && /^\s+(?:in|on|by|as|out|back|life|\d)\b/.test(after)
}
// A posting's title line, without the job board's own text around it. '' when what is left is not a title.
function postedRole(line: string, company: string): string {
  const own = company.split(/\s+/).map(nameWord).filter(w => w && !LEGAL_SUFFIX.has(w)).join(' ')
  const same = (s: string) => !!own && s.split(/\s+/).map(nameWord).filter(w => w && !LEGAL_SUFFIX.has(w)).join(' ') === own
  let role = (line.split(/\s*[|•·]\s*/)[0] ?? '').trim()
  const tail = /^(.+?)(?:\s+[-–—]\s+|,\s+|\s+(?:at|@)\s+)([^-–—]+)$/i.exec(role)
  if (tail && same(tail[2])) role = tail[1].trim()
  // "X - Nurse" loses the name; "X seeks a nurse" is a sentence about the company, and "X Nurse" cannot be told apart.
  const words = role.split(/\s+/)
  const n = own ? own.split(' ').length : 0
  if (n && words.length > n && words.slice(0, n).map(nameWord).join(' ') === own) {
    if (/^[-–—]$/.test(words[n])) role = words.slice(n + 1).join(' ')
    else if (/:$/.test(words[n - 1])) role = words.slice(n).join(' ')
    else return ''
  }
  const notTitle = /[.!?]\s|[.!?]$|[$£€]|\b(?:19|20)\d{2}\b|\b(?:is|are|was|were|has|have|we|you|our|your|join|looking|seeking|posted|apply|employer|salary|hourly|per (?:hour|week|year)|ago|log ?in|sign ?in)\b/i
  return role && role.split(/\s+/).length <= 20 && !same(role) && !notTitle.test(role) ? role : ''
}
// The current search saves a posting as its bare title, with no event kind and no word like "hiring". The page it was read from
// says what it is: a job page whose own address names that title, or a posting on a job board that numbers its postings.
const NOT_A_ROLE = /\b(?:roles|jobs|openings|positions|vacancies|careers|benefits|culture|teams?)$/i
function isPostingPage(lead: DraftCopyLead, role: string): boolean {
  if (lead.signal_kind || role.split(/\s+/).length < 2 || NOT_A_ROLE.test(role) || !lead.source_url || !isDiscoveryHiringLead({ signal: '', evidence_url: lead.source_url })) return false
  const { hostname, pathname } = new URL(lead.source_url)
  const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '')
  let path = pathname
  try { path = decodeURIComponent(pathname) } catch { /* the address as written */ }
  return `-${slug(path)}-`.includes(`-${slug(role)}-`) || (/(?:^|\.)(?:greenhouse\.io|lever\.co|ashbyhq\.com)$/i.test(hostname) && /\/(?:\d{5,}|[0-9a-f]{8}-[0-9a-f-]{27})(?:\/|$)/i.test(pathname))
}
// Words that deny, stop or dispute an event, and bad news about the company. One of either anywhere in the cited line and the
// line is not used at all: no opener and no reason for writing. A good line that happens to hold one loses its opener too;
// that is the safe side. A denial word counts only whole, with its own endings: a name beginning with "Halt", "Alleg" or
// "Stopp", "cutting-edge", "not-for-profit" and a ribbon cutting used to drop checked events.
const DISPUTED = /\b(?:not(?![- ]for[- ]profit\b)|never|no longer|without|den(?:y|ies|ied)|disput(?:e|es|ed|ing)|alleg(?:e|es|ed|edly|ing|ations?)|accus(?:e|es|ed|ing|ations?|ers?)|lawsuit|rumou?r(?:s|ed)?|cancel(?:s|led|ed|ling|ing|lations?)?|paus(?:e|es|ed|ing)|halt(?:s|ed|ing)?|stopp(?:ed|ing|ages?)|suspend(?:s|ed|ing)?|withdr(?:aw|aws|awn|awing|awals?|ew)|clos(?:ed|ing|es|ures?)|pull(?:s|ed|ing)? (?:out|back)|pulled|layoffs?|laid off|(?<!ribbon[- ])cut(?:s|ting)?(?!-edge\b| the ribbon)|false|incorrect|untrue|retract(?:s|ed|ing|ions?)?|correction|no one|nobody|critics?|claim(?:s|ed)|failed|fails?(?!-))\b|n['’]t\b/i
const ADVERSE = /\b(?:fine[sd]?|sue[sd]?|suing|lawsuits?|legal action|accus(?:e|es|ed|ing|ations?|ers?)|alleg(?:e|es|ed|edly|ing|ations?)|hack(?:ed|ers?|ing)|breach\w*|cyber ?-?attack\w*|attack\w*|ransomware|bankrupt\w*|insolven\w*|liquidat\w*|(?:in|into|entered|enters) administration|administrators|receivership|investigat\w*|probe[sd]?|fraud\w*|penalt\w*|loss(?:es)?|lost|missed|liabilit\w*|collaps\w*|scandal\w*|recall(?:s|ed)|guilty|convict\w*|deaths?|died|killed|fatal\w*|injur\w*|redundanc\w*|layoffs?|laid off|lays off|job cuts|shut(?:s|ting)? down|scrap\w*|abandon\w*|ditch\w*|postpon\w*|delay\w*|fired|sack(?:ed|s|ing)|w(?:ind(?:s|ing)?|ound) up|downsiz\w*|shr[aiu]nk\w*|exit\w*|went bust|quit\w*|resign\w*)\b/i
// Words that say something began or grew. A saved event kind of that sort says the same.
const GROWTH = /\b(?:open(?:s|ed|ing)?|rais(?:es|ed|ing)|w[io]n(?:s|ning)?|hir(?:es|ed|ing)|recruiting|launch\w*|expand\w*|expansion|grow(?:s|ing|th)?|grew|creat(?:es|ed|ing)|add(?:s|ed|ing)|appoint\w*|invest(?:s|ed|ing|ment)|buil(?:ds?|t|ding)|acquir(?:es|ed|ing)|bought|secur(?:es|ed|ing)|sign(?:s|ed)|mov(?:es|ed|ing)|partner(?:s|ed|ing))\b/i
const GROWTH_KINDS = new Set(['funding', 'raised_funding', 'expansion', 'launch', 'product_launch', 'contract', 'customer_win'])
// "We're not hiring": there is no posting to have seen.
const NOT_HIRING = /(?:\bnot(?![- ]for[- ]profit\b)|\bno longer|\bnever|n['’]t)\b[^.]{0,30}\b(?:hiring|recruiting|accepting|taking)\b/i

// The one connection between the event and the offer that can be stated: a subject both name. It says only that the
// source speaks of that subject, never that the company needs anything. The offer is read up to who or what it is for; the word
// must be one that stands alone as a subject (scheduling, logistics, recruitment), used as one in the cited line and
// not part of the company's name. Anything else returns '' and the email keeps the neutral reason.
const SUBJECT_WORD = /^\p{L}{4,}(?:ing|[^s]s|ment|tion|sion|ance|ence|ity)$/u
const NO_SUBJECT = new Set(('services solutions products tools systems teams companies businesses clients customers users people things firms agencies signals leads sources links offers '
  + 'something anything everything nothing during including following leading growing existing opening openings posting postings listing hiring being having making using working running '
  + 'building providing offering helping getting finding management equipment department development position location information organization organisation corporation').split(' '))
// A verb in the present tense after the name is what the company does ("X offers ..."); a plural noun there is not one ("X services include ...",
// "X prices start at ...").
const DESCRIBING = new RegExp(`^(?:\\p{Ll}+ly )?(${FINITE}|(?!(?:services|solutions|products|tools|systems|teams|companies|businesses|clients|customers|users|things|firms|agencies|locations|offices|branches|stores|shops)\\b)\\p{Ll}{2,}(?<!s)s)\\b(?!\\s+(?:are|were|start|include|vary|range|begin)\\b)`, 'u')
function sharedSubject(line: string, offer: string, company: string): string {
  const core = offer.replace(/^we\s+/i, '').split(/[.;:]|\s(?:for|to|that|which|who|so|in|with|from|by|at|on)\s/i)[0] ?? ''
  const own = new Set(company.split(/\s+/).map(nameWord))
  const offered = new Set(core.split(/[\s,/-]+/).map(nameWord).filter(w => SUBJECT_WORD.test(w) && !NO_SUBJECT.has(w) && !own.has(w)))
  const words = line.split(/[\s/]+/).map(nameWord)
  // used as a verb: "is marketing a ...", "and leads the ..."
  const verb = (i: number) => /^(?:is|are|was|were|be|been|am|who|that|which|it|he|she|they|we|to|not|by|of|for|after|before|while|when)$/.test(words[i - 1] ?? '') && /^(?:a|an|the|its|their|our|his|her|new|more|up|out|in|to|with)$/.test(words[i + 1] ?? '')
    || /^(?:a|an|the|its|their|our|his|her)$/.test(words[i + 1] ?? '')
  return words.find((w, i) => offered.has(w) && !verb(i)) ?? ''
}
// What the company says about itself on its own website, told back to it: "We're looking for an art director" becomes "you're looking for
// an art director". Without it a lead with a real fact and no date got "I came across X" (#1710, dazl.ai 2026-12-23). Only a whole
// first-person statement from the company's own site qualifies, and only one that says what is under way (hiring, expanding, opening):
// a company told what it is reads flattery, not a reason for writing. A line that also says "you" has two readers, and a customer's praise is
// printed on the same site in the same first person, so neither is used.
const PRAISE = /\b(?:happy|pleased|thrilled|delighted|impressed|satisfied|grateful|thanks?|recommend\w*|hired|amazing|awesome)\b/i
const UNDER_WAY_NOW = /\bwe(?:['’]re| are)\s+(?:(?:now|currently|also|still|always|actively)\s+)?(?:looking(?!\s+forward)|seeking|searching|hiring|recruiting|expanding|opening|launching|moving|relocating|growing|adding|building)\b/i
const YOURS: Record<string, string> = { we: 'you', our: 'your', ours: 'yours', us: 'you', ourselves: 'yourselves' }
function ownStatement(line: string, url: string | null | undefined, lead: DraftCopyLead, company: string, describing = false): string {
  const site = registrable(lead.company_domain ?? ''), words = line.split(/\s+/)
  if (!site || registrable(url ?? '') !== site || words.length < 5 || words.length > 35) return ''
  if (!(describing || UNDER_WAY_NOW.test(line)) || /\b(?:you|your|yours|i|my|me)\b/i.test(line) || PRAISE.test(line) || /[|•·:!?"“”]/.test(line)) return ''
  // "We're Hiring — Full-time, Internship & Freelance" is a heading in title case, not a sentence to tell back ("you're Hiring — ...").
  const long = words.slice(1).map(w => w.replace(/^[^\p{L}]+/u, '')).filter(w => /^\p{L}{4,}/u.test(w))
  if (long.length >= 2 && long.filter(w => /^\p{Lu}/u.test(w)).length * 2 > long.length) return ''
  return lowerFirstSafe(line, company).replace(/\b(we|our|ours|us|ourselves)\b/gi, (word, _w, at: number) => word === 'US' ? word : at >= 0 ? YOURS[word.toLowerCase()] : word)
}
// What the company's own site says it is or does, told back as that: "I saw on your site that X has served the town for 70 years". A
// search for a kind of company, not an event, saves such a line for every lead, and without it every draft of dazl.ai's first
// new-customer search on 2026-12-23 opened "I came across X", which says nothing about the company (#1710, #2259). Said about a company
// by another page it would read as news ("I saw that X is a ..."), so it is told back only from the company's own site, as one whole
// sentence with its subject. A boast is flattery, a line about what the company wants, believes or feels is not what it does, and selling
// up, retiring or owing money is not told back to a company.
const BOAST = /\b(?:best|leading|premier|top|finest|greatest|largest|number one|award[- ]winning|world[- ]class|unmatched|unrivall?ed|unparalleled|unbeatable|exceptional|outstanding|unforgettable|renowned|superior|the \p{Ll}+iest|(?:the|our|its) only|one of the (?:\p{Ll}+est|most|best|top|leading|first)|most (?:trusted|experienced|respected|popular|reliable|recommended))\b|#1\b/iu
const FEELING = '(?:proud|committed|dedicated|passionate|excited|eager|honou?red|delighted|thrilled|pleased|happy|glad|determined)'
const SO = '(?:(?:so|very|truly|really|always|\\p{Ll}+ly)\\s+)*'
const WISH = new RegExp(`^we(?:['’](?:re|ve|d)| are| have| had)?\\s+${SO}(?:striv(?:e|ed|ing)|strove|aim(?:ed|ing)?|believ(?:e|ed|ing)|lov(?:e|ed|ing)|pride|hop(?:e|ed|ing)`
  + `|want(?:ed|ing)?|wish(?:ed|ing)?|promis(?:e|ed|ing)|guarantee(?:d|ing)?|ensur(?:e|ed|ing)|valu(?:e|ed|ing)|car(?:e|ed|ing)|understand(?:ing)?|understood|know|knew`
  + `|think(?:ing)?|thought|feel(?:ing)?|felt|look(?:ed|ing)? forward)\\b`
  + `|(?:\\b(?:is|are|was|were|feels?|remains?)|['’]re)\\s+${SO}${FEELING}\\b|\\btak(?:e|es|ing) (?:great )?pride\\b`, 'iu')
const WISHES = /^(?:strives|aims|believes|loves|prides|hopes|wants|wishes|promises|guarantees|ensures|values|cares|understands|knows|thinks|feels|looks)$/
const SELLING_UP = /\b(?:for sale|being sold|(?:is|are|was|were|been|be) sold|sell(?:s|ing)? (?:the|our|its|their|this) (?:business|company|firm|practice|shop|store)|retir(?:e|es|ed|ing|ement)|debts?|struggl\w*|arrears|owe[sd]?|owing|hardship)\b/i
// A customer's words are printed on the same site in the same first person ("We used X for our kitchen", "We moved in last spring"), so a
// "we" line that names the company or tells what was done once may be theirs; one about what will be done is a promise.
const ONCE = /^we(?:['’](?:ll|d)| will| would| shall| can| could| may| might)\b|^we\s+(?:\p{Ll}+ly\s+)?(?:\p{Ll}{2,}ed|had|used|got|went|came|took|made|did|paid|found|chose|bought|saw|met|knew|left|gave|told|won|ran|began|brought|built|sold|spent)\b/iu
function siteDescription(line: string, url: string | null | undefined, lead: DraftCopyLead, company: string): string {
  const one = line.replace(/\.$/, '')
  const ends = [...one.matchAll(/[.!?](?=\s)/g)].filter(m => !NOT_SENTENCE_END.test(one.slice(0, m.index! + 1)))
  // "…" joins pieces of a page (lib/discover/check.ts quoteStatements), which are not one sentence.
  if (!/\.$/.test(line) || ends.length || /[;…]|\.{3}/.test(one) || [BOAST, WISH, SELLING_UP, ADVERSE, DISPUTED].some(re => re.test(one))) return ''
  if (/^we\b/i.test(one)) {
    const key = company.split(/\s+/).map(nameWord).find(w => w && !/^(?:the|a|an)$/.test(w))
    return ONCE.test(one) || one.split(/\s+/).some(w => /^\p{Lu}/u.test(w) && nameWord(w) === key) ? '' : ownStatement(one, url, lead, company, true)
  }
  const site = registrable(lead.company_domain ?? ''), words = one.split(/\s+/)
  if (!site || registrable(url ?? '') !== site || words.length < 5 || words.length > 35 || PRAISE.test(one) || /[|•·:!?"“”]/.test(one)) return ''
  const verb = statementVerb(one, company, false, true)
  return !verb || WISHES.test(verb) ? '' : /^(?:the|this)\b/i.test(one) ? lowerFirstSafe(one, company) : one
}
const NEWS_KINDS = new Set(['news', 'press_mention', 'funding', 'raised_funding', 'expansion', 'launch', 'product_launch', 'contract', 'customer_win'])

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

// What a customer types under "What you sell" is also a note to dazl. Only the part that says what is sold goes to a prospect:
// not who should be left out ("Not buyers: ..."), not a remark about the profile, not the seller's own name as a label, and not a
// line that was cut off in the middle ("..., and drafts the").
const PROFILE_NOTE = /^(?:(?:not|non|exclude\w*|avoid|skip|target\w*|ideal|best|our)[\s-]+)?(?:buyers?|customers?|clients?|audiences?|leads?|prospects?|exclusions?|targets?)\s*:|^no website\b/i
const CUT_OFF = /\s+(?:the|an?|and|or|of|for|to|with|from|your|our|their|its)$/i
function offerForProspect(name: string, offer: string): string {
  const after = offer.slice(0, name.length).toLowerCase() === name.toLowerCase() ? offer.slice(name.length) : ''
  const verb = /^\s+(\p{Ll}+s)\s/u.exec(after)?.[1]
  const own = /^\s*(?::|,\s+(?:an?|the)\s)/i.test(after) || (verb && baseVerb(verb)) ? after.replace(/^[\s:,]+/, '') : offer
  const said = own.split(/(?<=[.!?])\s+(?=\p{Lu})/u).filter((s, i) => i === 0 || !PROFILE_NOTE.test(s)).join(' ')
  return said.replace(/\s+[-–—]\s+(?:we|i)(?:\s+(?:are|am)|['’](?:re|m))\s.*$/i, '')
}
// A saved offer as long as the limit was cut there, often inside a word: keep it up to its last whole part.
function unclipped(o: string): string {
  if (o.length < MAX_OFFER - 1 || /[.!?)]$/.test(o)) return o
  const at = Math.max(o.lastIndexOf(','), o.lastIndexOf('. '))
  return at > o.length * 0.4 ? o.slice(0, at) : o.replace(/\s+\S*$/, '')
}
function wholeEnd(o: string): string {
  if (!CUT_OFF.test(o)) return o
  const comma = o.lastIndexOf(',')
  if (comma > o.length * 0.4) return o.slice(0, comma)
  while (CUT_OFF.test(o)) o = o.replace(CUT_OFF, '')
  return o
}
// "Web design agency" is what the seller is, not something it offers.
const BUSINESS = /\b(?:agency|company|firm|studio|supplier|contractor|consultancy|bakery|brokerage|manufacturer|distributor|wholesaler|retailer|provider|clinic|start-?up|shop|store)$/i
function businessKind(o: string): string {
  const bare = o.replace(/^an?\s+/i, '')
  const head = bare.split(/[,;:(]|\s(?:in|for|that|which|who|with|based|serving|from|near|across|of|to|speciali[sz]ing|offering|providing|helping)\s/i)[0].trim()
  if (!BUSINESS.test(head) || head.split(/\s+/).length > 6 || /\b(?:an?|the|your|our|their|my)\b/i.test(head)) return ''
  const first = head.split(/\s+/)[0]
  if (first !== head && baseVerb(first.toLowerCase()) && !/^(?:design|build|supply|support|craft)$/i.test(first)) return ''
  const an = /^[A-Z]{2,}\b/.test(first) ? /^[AEFHILMNORSX]/.test(first) : /^[aeiou]/i.test(first) && !/^(?:uni|use|eu|one\b)/i.test(first)
  return `we're ${an ? 'an' : 'a'} ${lowerFirst(bare)}`
}

// The stored offer is a profile line, not a sentence. Frame it without adding claims:
// "we ..." stays a we-sentence; a verb-led line becomes "we <verb> ..."; anything else is something the
// seller offers ("we offer <line>").
function offerSentence(name: string, offer: string, businessName: string): string {
  const o = wholeEnd(cutProse(offerForProspect(businessName, offer.length > MAX_OFFER ? offer : unclipped(offer)), 35).replace(/\.+$/, ''))
  if (/^I(?:\s|['’])/.test(o)) return `${o}.`
  const kind = businessKind(o)
  if (kind) return name ? `At ${name}, ${kind}.` : `${kind[0].toUpperCase()}${kind.slice(1)}.`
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
  // A "Greenfield...today announced" glued by an ellipsis is read as the words it joins; a day printed after the last sentence is a dateline.
  const saved = clean(excerpt, 450, true)
  const raw = withoutDateline(saved).replace(/^Today,\s+(?=\p{Lu})/u, '').replace(/(?<=\p{L})(?:\.{3}|…)(?=\p{Ll})/gu, ' ')
    .replace(TRAILING_DAY, '')
  // The words that are and are not allowed stay those of the whole line (raw); only the sentence told back starts after a headline.
  const stated = afterHeadline(raw, company)
  const short = stated.length <= 400 && stated.split(/\s+/).length <= 40
  const budget = stated.slice(0, 400).split(/\s+/).slice(0, 40).join(' ')
  const end = short ? undefined : [...budget.matchAll(/[.!?](?=\s|$)/g)].find(m =>
    !NOT_SENTENCE_END.test(budget.slice(0, m.index! + 1)) && /\s/.test(stated[m.index! + 1] ?? ''))
  const sentence = short ? stated : end ? budget.slice(0, end.index! + 1) : ''
  const whole = sentence.includes('?') ? '' : sentence.replace(/[.!]+$/, '')
  const signalDay = raw && lead.event_date && eventDayVerified(lead)
    ? new Intl.DateTimeFormat('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(new Date(lead.event_date))
    : null
  const hiring = isHiringTrigger(lead.signal ?? '', lead.signal_kind ?? null) || isPostingPage(lead, postedRole(whole, company))
  // In a job title the same words describe the job ("Fraud Analyst"), and "no longer hiring" is no posting at all. A sentence about the
  // company ("The Cedar Arts Board halted recruiting ...") is no job title, so every word of it counts.
  const title = hiring ? postedRole(whole, company) : ''
  const outsideTitle = title && !statementVerb(whole, company) ? raw.replace(title, ' ') : raw
  const barred = (hiring && NOT_HIRING.test(raw)) || ADVERSE.test(outsideTitle) || DISPUTED.test(outsideTitle)
  const seen = barred ? '' : whole
  // A line that stops without a full stop may have been cut short where it was saved ("... at 418 Station Ro", "... to strengthen"). It is
  // told back up to its last sentence end when it has one. With none, it is told back only when it is plain: the saved line, less a bare
  // day, starts with the company's name and its verb at once. Page text with a dateline, headline, bracket or aside around the sentence is
  // where saved lines are cut, so such a line must end its sentence. A line that ends on a word such as "of" or "the" is never told back.
  // Dropping a last clause instead could drop "subject to planning approval" or "according to ..." and say more than the line.
  const last = /[.!?)"”]$/.test(sentence) ? undefined : [...seen.matchAll(/[.!?](?=\s)/g)].filter(m => !NOT_SENTENCE_END.test(seen.slice(0, m.index! + 1))).at(-1)
  const tell = last ? seen.slice(0, last.index) : seen
  const closed = /[.!?)"”]$/.test(sentence) || !!last
  const found = statementVerb(tell, company)
  const plain = !!found && statementVerb(tell, company, true) === found && saved.replace(BARE_DAY, '').startsWith(tell)
  const verb = found && (closed || plain) && !(!closed && OPEN_END_WORD.test(tell)) ? found : ''
  // What the source is called when its line cannot be repeated. Without a saved event kind it is not called news.
  const source = hiring ? 'posting' : NEWS_KINDS.has(lead.signal_kind ?? '') ? 'news' : 'update'
  const role = verb || !hiring ? '' : postedRole(seen, company)
  // "I saw that on <day>, X is hiring" clashes in tense: something still going on is dated by its source instead.
  const ongoing = /^(?:is|are|has|have|will)$/.test(verb)
  const named = company && !sentence.includes('?') && (signalDay || source === 'news')
  const said = (/^(?:the|this)\b/i.test(tell) ? lowerFirstSafe(tell, company) : tell).replace(new RegExp(`\\btoday (?=${verb}\\b)`, 'u'), '')
  const toldDay = !!verb && !!signalDay && !ongoing && OWN_DAY.test(said)
  const sourceDay = ongoing || RELATIVE_DAY.test(said)
  const own = signalDay || (hiring && role) || (!closed && OPEN_END_WORD.test(seen)) ? '' : ownStatement(seen, lead.source_url, lead, company)
  // Only when nothing else would be said: an event, a posting or a named page keeps its own opener, and bad news or an unchecked proof
  // gives none. The saved line comes first; the qualify step's sentence was read for this company too, as one whole sentence.
  const otherwise = own || verb || (hiring && seen) || (raw && !barred && !hiring && named)
  const described = otherwise || barred || !excerpt ? ''
    : siteDescription(closed ? `${tell}.` : '', lead.source_url, lead, company) || siteDescription(clean(lead.fit_quote ?? '', 450, true), lead.fit_url, lead, company)
  const opener = own ? `I saw on your site that ${own}.` : described ? `I saw on your site that ${described}.` : verb
    ? signalDay
      ? toldDay
        ? `I saw that ${said}.`
        : sourceDay ? `I saw ${hiring ? 'from ' : ''}the ${signalDay} ${source} that ${said}.` : `I saw that on ${signalDay}, ${said}.`
      : `I saw ${company && tell.startsWith(company) ? '' : 'that '}${said}.`
    : hiring && seen
      ? `I saw your job posting${role ? ` for ${role}` : ''}${signalDay ? `, dated ${signalDay}` : ''}.`
      : raw && !barred && !hiring && named
        ? `I saw the ${signalDay ? signalDay + ' ' : ''}${source} about ${company.replace(/\.+$/, '')}.`
        : `I came across ${company || 'your company'} and thought it was worth writing directly.`
  // Why the email was sent, and nothing more: the event is never said to create a need for the offer.
  const about = sharedSubject(seen, offer, company)
  const welcome = hiring || GROWTH_KINDS.has(lead.signal_kind ?? '') || GROWTH.test(seen)
  // A told line's own day dates the event as well as the saved day would.
  const tie = !signalDay || !(opener.includes(signalDay) || toldDay) || !welcome || barred ? ''
    : about ? ` What that ${source} says about ${about} is why I'm writing to you.` : ` That ${source} is why I'm writing to you.`
  return {
    subject: `Quick question for ${company || contactName || 'you'}`.slice(0, 150),
    body: `Hi ${who},\n\n${opener}\n\n${offerSentence(seller, offer, name)}${tie}\n\nOpen to a quick chat?\n\nThanks,${seller ? `\n${seller}` : ''}`,
  }
}

// A title before the name is not the name ("Hi Dr.,"), and an initial alone is not a first name ("Hi K.,"). With only a
// surname after the title, the title stays with it ("Hi Dr. Ross,"); a suffix after the surname is not a word of the name.
const HONORIFIC = /^(?:dr|doctor|mr|mister|mrs|ms|mx|miss|prof|professor|sir|dame|madam|mme|mlle|lady|lord|rev|reverend)\.?$/i
const SUFFIX = /^(?:jr|sr|ii|iii|iv)\.?$/i
const GIVEN = /^(?!\p{L}\.?$)[\p{L}][\p{L}\p{M}'’.-]{0,48}$/u
// A reply already has context. Don't introduce a new claim from the search
// signal, paste the source URL, or guess that the recipient needs the offer.
export function followupName(name: string | null | undefined): string {
  const words = clean(name ?? '', 150).split(' ').filter(Boolean)
  while (words.length > 1 && SUFFIX.test(words.at(-1)!)) words.pop()
  let at = 0
  while (HONORIFIC.test(words[at] ?? '')) at++
  if (!at) return GIVEN.test(words[0] ?? '') ? words[0] : 'there'
  // "Mr and Mrs Ross", "dr ross": what follows the title is not a name written as one.
  const next = words[at] ?? ''
  if (!/^\p{Lu}/u.test(next) || !GIVEN.test(next)) return 'there'
  return words.length === at + 1 ? `${words[at - 1]} ${next}` : next
}

// #2606: a draft greets its lead's person by name only at an address shaped like that person's own name (nameBound), read
// without a title or suffix ("Dr. Amira Haddad" is amira.haddad@, ahaddad@ or dr.haddad@); never at a shared inbox. An address that
// only contains part of the name (joanne@ for Ann Lee) is not hers, so the draft says "Hi there".
export function addressOfPerson(email: string | null | undefined, name: string | null | undefined): boolean {
  const local = (email ?? '').trim().toLowerCase().split('@')[0] ?? ''
  const words = clean(name ?? '', 150).split(' ').filter(Boolean)
  while (words.length > 1 && SUFFIX.test(words.at(-1)!)) words.pop()
  while (words.length > 1 && HONORIFIC.test(words[0]!)) words.shift()
  const bare = words.join(' ')
  if (!local || !bare || isGenericInbox(email)) return false
  return nameBound(local, bare) || nameBound(local.replace(/^dr[._-]?/, ''), bare)
}

export function composeFollowupCopy(name: string | null, replied: boolean, last: boolean, bookingUrl?: string | null): string {
  const opening = replied ? 'Thanks for getting back to me.' : 'A quick follow-up on my earlier note.'
  const message = last
    ? "Last note from me. If this isn't a priority right now, no problem. I won't follow up again."
    : `${opening} Would a short call this week make sense?`
  const book = bookingUrl ? `\n\nYou can grab a time here: ${bookingUrl}` : ''
  return `Hi ${followupName(name)},\n\n${message}${book}\n\nThanks,`
}
