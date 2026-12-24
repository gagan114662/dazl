// Is a claimed event day supported by the FETCHED page for THIS company and THIS event (#460)? A day that merely appears somewhere on the page does not date the
// event: a publication / update stamp ("Published ...", "Posted ...", "Updated ...") dates the page, another company's announcement or an unrelated conference on
// the same day dates something else, and a page with no date at all supports none. The day counts only when it is stated, outside a stamp, in the very sentence that
// carries the evidence quote, or in a sentence that names the same company and describes the same event (shares at least two content words with the quote).
// Within a sentence, nothing may stand between this company's mention and the day that starts another party's statement: "Aurora opened an office, while
// UnrelatedCo launched a tool on 2026-10-15" (or "..., as the city held a festival on ...") dates someone else's event, not Aurora's opening (#460 review).
// Anything else is undated: the default is "unknown", never a kept guess. Pure; no model, no network.
import { datePositions, eventYears } from './date-in-text.ts'
import { NOT_EVENT } from './page-timing.ts'

// A publication / update stamp just before a day: "Posted ...", "Published ...", "Updated ..." date the page. "announced on <day>" is
// the company's own statement of when, so it is not a stamp here (page-timing's CUE, which reads publication lines, does include it).
const STAMP = /(?:posted|published|reposted|republished)\b[^.\n]{0,25}$/i

const STOP = new Set('this that with from have been were they their will would could should about into over after before more most other these those when where which while also very just than then them what your ours its our new'.split(' '))
const SUFFIX = new Set(['inc', 'llc', 'ltd', 'corp', 'corporation', 'company', 'co', 'gmbh', 'sarl', 'sas', 'plc', 'lp', 'llp', 'the', 'group'])
const words = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').split(/[^a-z0-9]+/).filter(Boolean)
// a number of any length is part of a name ("<Name> 7" is not "<Name> 42"), so a one-digit word is kept
const companyTokens = (company: string) => words(company).filter(w => !SUFFIX.has(w) && (w.length > 1 || /\d/.test(w)))
const normalise = (s: string) => s.replace(/\s+/g, ' ').trim()

interface Span { start: number; end: number }
// Sentence spans. A period inside a date match ("Oct. 15") or an abbreviation is not a boundary.
// Scripts that end sentences without a following space or capital (。！？ Japanese/Chinese, । Hindi, ؟ Arabic) end them on the mark itself.
function sentences(text: string, protectedSpans: Span[]): Span[] {
  const out: Span[] = []; let start = 0
  for (const m of text.matchAll(/[.!?]+["')\]]?\s+(?=[A-Z0-9"“(])|[。！？।؟]+\s*/g)) {
    const at = m.index! + m[0].length
    if (protectedSpans.some(p => m.index! >= p.start && m.index! < p.end)) continue
    if (/\b(?:Mr|Mrs|Ms|Dr|St|Inc|Ltd|Co|Corp|vs|No|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.\s*$/.test(text.slice(Math.max(0, m.index! - 6), m.index! + 1))) continue
    out.push({ start, end: at }); start = at
  }
  out.push({ start, end: text.length }); return out
}

// (Other scripts only.) Clause spans inside one sentence: a connective that starts another statement ("; ", " while ", " whereas ", " but ",
// " after ", " before ", " following ", " until ", ", and ", " and " + a capitalised subject AND a verb ("and UnrelatedCo
// launched", not "Toronto and Vancouver on"), ", which / who / whose" (unless it follows this company's own name), " - ",
// " meanwhile ", " although ", and the native clause commas 、，، ) begins a new clause. A date's own text and the company's
// own name ("Smith and Sons", "Better But Cheaper") are never split. A day inside parentheses has the parenthetical as its
// clause ("(UnrelatedCo launched a tool on <day>)"); parentheses split nothing else, so "Aurora (Toronto) opened ... on <day>" stays whole. (", as" is not a break: "..., as the firm said on <day>"
// is still the company's own statement.)
const CLAUSE_BREAK = /;\s*|\s+(?:while|whereas|but|meanwhile|although|though|after|before|following|until)\s+|,\s+(?:and|while|whereas|but|meanwhile)\s+|\s+and\s+(?=(?:[A-Z][\w&.'’-]*\s+){1,4}[a-z]+(?:ed|es|s)\b)|,\s+(?:which|who|whose)\s+|\s+[-–—]\s+|[、，،]\s*/g
// Known fail-closed losses: an aside ("Aurora - the Toronto firm - opened ...") or "after months of ..." cuts the company off its
// own day; such an event reads undated (held), never wrongly dated.
function clauses(text: string, s: Span, protectedSpans: Span[], name = ''): Span[] {
  const out: Span[] = []; let start = s.start
  const part = text.slice(s.start, s.end)
  for (const m of part.matchAll(CLAUSE_BREAK)) {
    const at = s.start + m.index!
    if (protectedSpans.some(p => at >= p.start && at < p.end)) continue
    if (/^,\s+(?:which|who|whose)\s/i.test(m[0]) && name && text.slice(Math.max(s.start, at - name.length), at).toLowerCase() === name.toLowerCase()) continue // "Aurora Agency, which opened ..." is still Aurora's clause
    out.push({ start, end: at }); start = at + m[0].length
  }
  out.push({ start, end: s.end }); return out
}

// Latin script: another subject between this company's mention and the day. A capitalised word that is not part of the
// company's name, not a month / weekday / sentence word, and not a place (a capitalised run after "in / at / on / along /
// across / near / from / to / throughout / around", or chained to one by "and" or a comma: "in Toronto and Vancouver", "in
// Toronto, ON" - but not when a verb follows it: "in Austin, UnrelatedCo launched") names someone else, so
// the day belongs to that someone: "Aurora opened an office, while UnrelatedCo launched a tool on <day>" (#460 review). A ';'
// between them ends the statement too. Datelines ("TORONTO, Oct. 15, 2026 - Aurora ..."), "(on <day>)" and "after months of
// planning" put no other subject in between and still bind. Known fail-closed losses: a joint announcement ("Aurora and Beta
// Labs opened ...") and an aside naming a non-place ("Aurora - the firm Gartner ranked - opened ...") read undated.
const PREP = new Set(['in', 'at', 'on', 'along', 'onto', 'across', 'near', 'from', 'to', 'throughout', 'around', 'into', 'outside', 'inside'])
const PLAIN_CAPS = new Set('the a an it its this that these those today yesterday on in at by for with and but while after before as so also then mr ms mrs dr st prnewswire businesswire globenewswire'.split(' '))
const COUNTERPART = new Set('after before following alongside beside besides with as when while than unlike like versus vs against'.split(' '))
const LEGAL = new Set('inc ltd llc corp co plc gmbh'.split(' '))
const CAL = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\.?$/i
const fold = (t: string) => Array.from(t, ch => { const f = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, ''); return f.length === ch.length ? f : ch }).join('')
// A connective between the mention and the day starts another statement, whatever case its subject is in: "; ", " while ",
// " whereas ", " but ", " meanwhile ", " although ", " though ", ", which / who / whose" (not right after the company's own
// name), and " and / as / when / once / since / after / before / following / until " when another subject and a verb in
// any tense follow before the next comma ("before the city held", "and the city will launch", "as UnrelatedCo launched",
// "with UnrelatedCo launching"). The subject is 1-4 words that are not a preposition or a verb form, and not the company
// itself ("it", "the firm"), so "after months of planning, opened", "runs until <day>", "in Toronto and Vancouver on <day>",
// "and hired ten designers", "and on <day> the ribbon was cut" and "as the firm said on <day>" still bind (#460 review).
// Matched on the text from the gap onwards (the lookahead may read past the day); only a match that starts inside the gap counts.
const PAST = String.raw`(?:held|spoke|sold|won|made|began|broke|took|ran|met|built|cut|set|hit|led|left|became|got|gave|bought|brought|chose|drew|fell|found|grew|kept|lost|paid|put|rose|said|sent|spent|struck|told|went|wrote)`
const VERB = String.raw`\b(?:${PAST}|(?!(?:its|this|his|hers|theirs|ours|yes|less|plus|thus|was|is|has|does)\b)[a-z]{2,}(?:ed|es|s)|(?:will|shall|would|is|are|was|were|has|have|had)\s+[a-z]+)\b`
const SUBJ = String.raw`(?!(?:it|they|we|he|she|the\s+(?:firm|company|agency|business|group|team))\b)(?:(?:the|a|an|its|their|his|her|this|that)\s+)?(?:(?!(?:of|in|on|at|for|to|from|with|by|into|over|and|or)\b)(?![a-z]+(?:ed|ing|ly)\b)[A-Za-z0-9&'’.-]+\s+){1,4}?`
const VERB_WORD = new RegExp(String.raw`^(?:${PAST}|spoke|(?!(?:its|this|his|hers|theirs|ours|yes|less|plus|thus|as|us|is|was|has|does)$)[a-z]{2,}(?:ed|es|s|ing))$`)
const LATIN_BREAK = new RegExp(String.raw`;|\s+(?:while|whereas|but|meanwhile|although|though)\s+|,\s+(?:which|who|whose)\s+|,?\s+(?:and|as|so|when|once|since|after|before|following|until)\s+(?=${SUBJ}${VERB})|,?\s+with\s+(?=${SUBJ}[a-z]+ing\b)`, 'gi')
function connectiveIn(tail: string, gap: number): boolean {
  const own = /^\s*,\s+(?:which|who|whose)\s/i.test(tail)   // "Aurora Agency, which opened ..." is still Aurora's
  for (const m of tail.matchAll(LATIN_BREAK)) {
    if (m.index! >= gap) break
    if (!(own && m.index! === 0)) return true
  }
  return false
}
function otherSubjectBetween(segment: string, co: string[], known: Set<string> = new Set()): boolean {
  if (segment.includes(';')) return true
  segment = segment.replace(/^\s*\([^()]*\)/, ' ')   // an aside right after the name ("Aurora Agency (Toronto) opened ...") is about the company
  const toks = [...segment.matchAll(/[A-Za-z0-9][A-Za-z0-9&'’.-]*|,/g)].map(m => m[0])
  let place = false, attached = true   // attached: still in the capitalised run straight after the company's name
  for (let i = 0; i < toks.length; i++) {
    const w = toks[i], prev = (toks[i - 1] ?? '').toLowerCase(), next = toks[i + 1] ?? ''
    if (w === ',') { attached = false; continue }
    const lw = w.toLowerCase().replace(/[.'’]+$/, '')
    if (/^[A-Z]/.test(w) && w.length > 1) {
      const capPrev = /^[A-Z]/.test(toks[i - 1] ?? '')
      // a place: right after a preposition, or chained to a place by "and", a comma or another capitalised word - unless the
      // word is followed by a verb, which makes it a subject ("in Austin, UnrelatedCo launched ...")
      if (LEGAL.has(lw) && (i === 0 || co.includes(prev.replace(/[.'’]+$/, '')))) continue   // "Aurora Agency Inc. opened ..."
      // followed by a verb or a legal suffix, the word is a subject ("in Austin, UnrelatedCo launched", "in Ottawa, Zenith Corp opened")
      // A possessive place phrase names the company's own site, not another actor:
      // "its Toronto building/headquarters". Keep genuine third-party subjects and clause breaks unchanged.
      const ownedSite = prev === 'its' && /^(?:building|premises|headquarters)$/i.test(next)
      const verbNext = (!ownedSite && VERB_WORD.test(next) && !PREP.has(next)) || LEGAL.has(next.toLowerCase().replace(/[.'’]+$/, ''))
      // a capital joined by a comma is a place only when a place's neighbour follows ("Toronto, ON on", "Austin, Texas and"):
      // "in Toronto, Zenith held a gala" and "in Toronto, UnrelatedCo's tool launched" name someone else
      const placeNext = !next || next === ',' || next === 'and' || PREP.has(next) || /^[A-Z0-9]/.test(next)
      if (PREP.has(prev)) place = !verbNext
      else if (place && prev === ',') place = !verbNext && placeNext
      else if (place && (prev === 'and' || capPrev)) place = !verbNext
      else place = false
      // the quote's own capitals are the company's - unless one is followed by a verb away from the name ("as UnrelatedCo launched")
      // or one introduced as a counterpart ("after UnrelatedCo's launch", "alongside UnrelatedCo, launching ...")
      const quoted = known.has(lw) && (!verbNext || attached) && !COUNTERPART.has(prev)
      if (!(place || co.includes(lw) || quoted || PLAIN_CAPS.has(lw) || CAL.test(w))) return true
      continue
    }
    attached = false
    if (lw !== 'and') place = false
  }
  return false
}

// A mention inside someone else's modifier is not the event's subject. Looking only
// from a name toward a day loses the governing subject before that name, e.g.
// "UnrelatedCo, which partners with Aurora Agency, opened ... on <day>".
// Conservative: prepositional and parenthetical mentions stay undated even when
// natural-language resolution would need a model to decide their role.
function subordinateMention(prefix: string): boolean {
  if (prefix.lastIndexOf('(') > prefix.lastIndexOf(')')) return true
  if (/,\s*(?:which|who|whose)\b/i.test(prefix)) return true
  if (/\b(?:hired|engaged|retained|selected|appointed|acquired|bought|owns|owned|partner)\s*$/i.test(prefix)) return true
  return /\b(?:with|of|for|by|from|to|alongside|beside|near|including|than|unlike|versus|vs)\s*$/i.test(prefix)
}

// #2250: a day written the French, German, Spanish or Portuguese way. The rules above find another subject or a second statement by English
// words, so they cannot judge such a sentence. This one accepts a single shape and holds everything else: the evidence quote's own
// sentence, standing whole on the page, has this company as its subject and the day introduced as the day it happened ("<Company> eröffnet
// am <day> ...", "Le <day>, <Company> a ouvert ..."), with no other clause, second party or publication / edit stamp in between. Known
// fail-closed losses: an aside in commas, and a subject other than the company's name ("La sede de la empresa fue inaugurada el <day>").
const LOCAL_ARTICLE = String.raw`(?:(?:l['’]|(?:le|la|les|der|die|das|el|los|las|o|a|os|as)\s+)(?:(?:entreprise|soci[ée]t[ée]|firma|empresa|compa[ñn][íi]a)\s+)?)?`
const LOCAL_ON = String.raw`(?:le|am|el(?:\s+d[íi]a)?|em|no\s+dia)(?:\s+(?:lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|lunes|martes|mi[ée]rcoles|jueves|viernes|s[áa]bado|domingo),?)?`
const LOCAL_BREAK = /[,;:()–—!?]|\s-\s|(?<![\p{L}])(?:et|und|y|e|ou|oder|mais|aber|pero|mas|tandis|pendant|alors|apr[èe]s|avant|depuis|d[èe]s|lorsque|quand|puis|qui|que|qu|dont|o[ùu]|während|nachdem|bevor|sowie|als|wenn|dass|seit|bis|vor|nach|mientras|despu[ée]s|antes|tras|hasta|desde|cuando|quien|cuyo|enquanto|depois|ap[óo]s|at[ée]|quando|quem|cujo)(?![\p{L}])/iu
const LOCAL_OTHER = /(?<![\p{L}])(?:clients?|clientes?|kund(?:e|en|in)|partenaires?|partner(?:s|in)?|socios?|parceir[oa]s?|concurrente?s?|konkurrent(?:en)?|f[ée]licite|gratuliert|felicita|parabeniza)(?![\p{L}])/iu
const LOCAL_STAMP = /(?:publi[ée]+s?|mis(?:e|es)?\s+à\s+jour|modifi[ée]+s?|ver[öo]ffentlicht|aktualisiert|ge[äa]ndert|publicad[oa]s?|actualizad[oa]s?|modificad[oa]s?|atualizad[oa]s?|stand|abgerufen|gepr[üu]ft|\p{L}*schluss|\p{L}*frist|zahlbar|f[äa]llig)\s*$/iu
// "am <day>" also introduces a stamp, a deadline or a due date ("Anmeldeschluss am ..."), so the statement must carry a verb that reports
// something the company did: opened, launched, appointed, raised, acquired, signed, moved, announced. Any other verb holds the day.
const LOCAL_EVENT = /(?<![\p{L}])(?:er[öo]ffne(?:t|te|ten|n)|startet(?:e|en)?|gestartet|lanciert(?:e|en)?|weiht(?:e|en)?|eingeweiht|bezieht|bezog|bezogen|zieht|zog|umgezogen|[üu]bernimmt|[üu]bernahm|[üu]bernommen|erwirbt|erwarb|erworben|ernennt|ernannte?|beruft|berief|berufen|erh[äa]lt|erhielt|erhalten|ouvre(?:nt)?|ouverte?s?|inaugur\p{L}+|lanc(?:e|ent|[ée]e?s?)|nomm(?:e|ent|[ée]e?s?)|lev[ée]|acquiert|acquis|rachet\p{L}+|sign(?:e|ent|[ée])|emm[ée]nag\p{L}+|annonc\p{L}+|abre|abri[óo]|abrieron|abriu|abriram|abierto|aberto|lanz\p{L}+|lan[çc]\p{L}+|nombr[óo]|nomeou|adquiri[óou]+|firm[óo]|assinou|anunci\p{L}+|recaud[óo]|captou|traslad[óo]|mudou)(?![\p{L}])/iu
const LOCAL_AUX = /^\s*(?:(?:gruppe|groupe?|grupo)\s+)?(?:hat|haben|wurde|ist|a|ont|est|ha|han|fue|foi)$/iu
// In French, Spanish and Portuguese a capitalised word inside the statement is a place or the company's own name only after a small word
// ("à Laval", "en Cuenca"); standing on its own it is another party ("félicite Zenith"). German capitalises every noun, so it says nothing there.
const otherNameIn = (mid: string): boolean => {
  let allowed = true   // "Aurora Group a ouvert": still the company's own name
  for (const w of mid.split(/\s+/).filter(Boolean)) {
    if (/^(?:[ld]['’])?\p{Lu}/u.test(w)) { if (!allowed && !/^[ld]['’]/.test(w)) return true }
    // an article keeps a place open only after its preposition ("sur la Place"), so "soutient la Clinique Zenith" is another party
    else allowed = /^(?:à|a|au|aux|en|em|no|na|dans|de|du|des|del|do|da|dos|das|sur)$/i.test(w) || (allowed && /^(?:la|le|les|el|los|las|o|os|as)$/i.test(w))
  }
  return false
}
function localDayBound(eventDate: string, pageText: string, quote: string, company: string): boolean {
  const q = normalise(quote).replace(/^(?:\.{3,}|…)+\s*/, ''), name = normalise(company)
  if (name.length < 2) return false
  const days = datePositions(q), own = days.find(d => d.day === eventDate && d.local)
  if (!own) return false
  const all = sentences(q, days.map(d => ({ start: d.index, end: d.end }))), s = all.find(x => own.index >= x.start && own.index < x.end)!
  // one event sentence only: "X a ouvert ... . X a signé ... le <day>." dates the signing, not the opening the lead is about
  if (all.some(x => x !== s && LOCAL_EVENT.test(q.slice(x.start, x.end)))) return false
  if (days.some(d => d.index !== own.index && d.index >= s.start && d.index < s.end)) return false
  const sentence = q.slice(s.start, s.end).trim(), at = own.index - s.start
  const before = sentence.slice(0, at), after = sentence.slice(at + own.end - own.index)
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), subject = LOCAL_ARTICLE + esc + String.raw`(?![\p{L}\p{N}])`
  const companyFirst = new RegExp(String.raw`^${subject}(\s.*?)\s${LOCAL_ON}\s+$`, 'iu').exec(before)
  if (companyFirst) {
    const mid = companyFirst[1]
    // "hat am <day> ... eröffnet": the verb of a compound tense stands after the day, in the same clause
    if (!LOCAL_EVENT.test(mid) && !(LOCAL_AUX.test(mid) && LOCAL_EVENT.test(after.split(LOCAL_BREAK)[0]))) return false
    if (LOCAL_BREAK.test(mid) || LOCAL_OTHER.test(mid) || LOCAL_STAMP.test(mid)) return false
    // "<Company> zufolge eröffnet Zenith am ...": the company is the source of the news, another one is the subject
    if (/(?:^|\s)(?:zufolge|laut|gemäß|nach\s+angaben|selon|según|(?<!\bsu\s)segundo)(?=\s|$)/iu.test(mid)) return false
    if (!/\sam\s+$/i.test(before) && otherNameIn(mid)) return false
  } else {
    // "Am <day> eröffnete <Company> ...", "Le <day>, <Company> a ouvert ...": at most one verb stands between the day and the company
    if (!new RegExp(String.raw`^${LOCAL_ON}\s+$`, 'iu').test(before)) return false
    if (!new RegExp(String.raw`^,?\s+(?:\p{Ll}+\s+)?${subject}\s+\p{L}`, 'u').test(after)) return false
    if (!LOCAL_EVENT.test(after.replace(/^,/, '').split(LOCAL_BREAK)[0])) return false
    if (LOCAL_OTHER.test(after.split(/[,;]/)[after.startsWith(',') ? 1 : 0] ?? '')) return false
  }
  // The sentence stands on the page from its own beginning: a quote cut out of "Le cabinet qui conseille <Company> a ouvert ..." is another
  // subject's statement. A page read as one line runs its heading into the first sentence, so a capitalised word before it is allowed.
  const body = pageText.replace(/[^\S\n]+/g, ' ')
  const there = new RegExp(sentence.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+'), 'gu')
  return [...body.matchAll(there)].some(m => {
    const lead = body.slice(Math.max(0, m.index - 80), m.index)
    if (/(?:^|\n|[.!?»”"])\s*$/.test(lead)) return true
    const words = lead.trim().split(/\s+/), last = words[words.length - 1], prev = words[words.length - 2] ?? ''
    return /^[\p{Lu}\p{N}]/u.test(last) && !/[,;(–—-]$/.test(last) && !/^(?:der|des|du|de|del|do|da|von|vom)$/i.test(prev)
  })
}

// #2608: a sentence that refers back to the company instead of naming it ("<Company> has raised $20M across 2 rounds. The latest is a $12M
// Series A announced on <day>, led by ...") dates that company's event only when every link of the reference is plain: the dated sentence is
// the evidence quote's own, it opens on a word that can only point back (it, they, its, their, the company / firm / round / latest ...), the
// sentence just before it has this company as its subject and tells the company's own event (its name, not held in a phrase such as "An
// investor in <Company>" or "The fund <Company> raised", followed by "has raised", "secured", "received", "opened", "launched" or "hired"),
// and neither sentence brings in another party or a second statement: no other organisation, named or not ("acquired a startup", "a
// customer"), and before the day in the dated sentence no capitalised word but the company's own and a round's name. Known fail-closed
// losses: a referring sentence two sentences on, a sentence before it with any other verb, one that names an investor the quote does not
// repeat, and a place named before the day.
const REFERS = /^\s*(?:it|they|its|their|(?:the|this|that)\s+(?:(?:new|latest|recent|most\s+recent|first)\s+)?(?:company|firm|business|startup|start-up|organisation|organization|team|latest|round|deal|raise|funding|financing|investment|acquisition|announcement))\b/i
const OWN_EVENT = /^\s+(?:(?:has|have|had)\s+)?(?:(?:now|already|recently|just)\s+)?(?:raised|secured|received|opened|launched|hired)\b/
// a word just before the name that makes it part of someone else's phrase ("an investor in", "the fund that backed", "investors backing")
const DEPENDENT = new Set('a an the its their his her our your this that which who whose whom and or nor of in on at for to from with by into over about against alongside beside besides including like than unlike versus vs via behind among between after before following under'.split(' '))
// a subject phrase that holds the name instead of being it ("The fund <Company> raised has ...", "Its customer <Company> ...")
const HELD = /\b(?:[Tt]he|[Aa]n?|[Tt]his|[Tt]hat|[Ii]ts|[Tt]heir|[Oo]ur|[Hh]is|[Hh]er|[Ee]ach|[Ee]very)\s+(?:[a-z][a-z-]*\s+){1,3}$/
// an unnamed organisation, or a deal that brings one in, which "it", "the company" or "the latest" could point to instead
const OTHER_ORG = /\b(?:compan(?:y|ies)|firms?|startups?|start-ups?|business(?:es)?|organi[sz]ations?|subsidiar(?:y|ies)|partner\w*|customers?|clients?|investors?|backers?|acquir\w*|acquisitions?|buyers?|rivals?|competitors?|brands?|merg(?:e|ed|er|ers|ing)|bought|buys|sold|sells|spun|spin-?offs?|portfolio|invest(?:s|ed|ing)|investments?(?=\s*(?:in(?:to)?\b|,)))\b/i
const STAGE = new Set(['series', 'seed', 'pre-seed'])
// Currency codes come from the platform's currency inventory, and count only beside an amount.
const CURRENCIES = new Set(Intl.supportedValuesOf('currency').map(code => code.toLowerCase()))
const strangerIn = (segment: string, co: string[]) => [...segment.matchAll(/[A-Za-z0-9][A-Za-z0-9&'’.-]*/g)].some(m => {
  const w = m[0].replace(/\.+$/, '').replace(/['’]s?$/, '').toLowerCase()
  const tail = segment.slice(m.index! + m[0].length)
  const amount = (/^[A-Z]{3}$/.test(m[0]) && CURRENCIES.has(w) && /^\s*\d/.test(tail)) || (/^[A-Z]{2}$/.test(m[0]) && /^\$\s*\d/.test(tail))
  return !amount && /^[A-Z]/.test(m[0]) && w.length > 1 && !(co.includes(w) || PLAIN_CAPS.has(w) || LEGAL.has(w) || STAGE.has(w) || CAL.test(w))
})
function refersBack(text: string, sents: Span[], s: Span, day: number, co: string[], mention: RegExp, qCaps: Set<string>): boolean {
  const opener = REFERS.exec(text.slice(s.start, s.end))
  const i = sents.indexOf(s)
  if (!opener || i < 1) return false
  const from = s.start + opener[0].length, gap = text.slice(from, day)
  if (connectiveIn(text.slice(from, s.end), gap.length) || strangerIn(gap, co) || OTHER_ORG.test(gap)) return false
  const prev = sents[i - 1], sent = fold(text.slice(prev.start, prev.end))
  const last = [...sent.matchAll(mention)].pop()
  if (!last) return false
  const at = prev.start + last.index!, end = at + last[0].length
  const prefix = text.slice(prev.start, at), word = (prefix.match(/([A-Za-z’']+)\s*$/)?.[1] ?? '').toLowerCase()
  if (subordinateMention(prefix) || HELD.test(prefix) || DEPENDENT.has(word) || /ed$/.test(word) || (/ing$/.test(word) && !ING_NOUN.test(word))) return false
  const tail = text.slice(end, prev.end)
  if (!OWN_EVENT.test(tail) || connectiveIn(tail, tail.length) || OTHER_ORG.test(tail)) return false
  // another party named in the sentence before could be what "it" or "the firm" points to
  return ![...tail.matchAll(/\b[A-Z][A-Za-z0-9&'’.-]*/g)].some(m => {
    const w = m[0].toLowerCase().replace(/[.'’]+$/, '')
    return m[0].length > 1 && !(co.includes(w) || qCaps.has(w) || PLAIN_CAPS.has(w) || LEGAL.has(w) || CAL.test(m[0]))
  })
}

export function eventDateBound(eventDate: string | null, pageText: string, quote: string, company: string): { bound: boolean; why: string } {
  if (!eventDate || !/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) return { bound: false, why: 'no event date' }
  const text = normalise(pageText), q = normalise(quote)
  const evYear = +eventDate.slice(0, 4), older = eventYears(q).filter(y => y <= evYear - 2)   // background years ("founded in 2020") do not date the event
  if (older.length) return { bound: false, why: `the quote itself names ${Math.min(...older)}, an earlier year than the claimed day` }
  const positions = datePositions(text)
  const stated = positions.filter(d => d.day === eventDate && !d.ambiguous)
  if (stated.some(d => d.local) && localDayBound(eventDate, pageText, quote, company)) return { bound: true, why: 'stated in the evidence sentence, whose subject is this company' }
  const hits = stated.filter(d => !d.local)
  if (stated.length && !hits.length) return { bound: false, why: 'the day is stated on the page, but not for this company and event' }
  if (!hits.length) {
    // #780: a numeric date whose day/month order the page does not settle ("08/10/2026") is either reading, so it is no reading.
    const amb = positions.find(d => d.day === eventDate && d.ambiguous)
    if (amb) { const other = positions.filter(d => d.index === amb.index && d.day !== eventDate).map(d => d.day); return { bound: false, why: `the page writes "${text.slice(amb.index, amb.end)}", which reads as ${eventDate} or ${other.join(' or ')} depending on day/month order, and the page does not settle which` } }
    return { bound: false, why: 'the fetched page never states that day' }
  }
  const qCore = q.replace(/^(?:\.{3,}|…)+\s*/, '').replace(/\s*(?:\.{3,}|…)+$/, '')   // a cut quote's ellipsis, as verifyEvidence strips it
  const qAt = qCore ? text.toLowerCase().indexOf(qCore.slice(0, 80).toLowerCase()) : -1
  const dateSpans = positions.map(d => ({ start: d.index, end: d.end }))
  const name = normalise(company)
  const nameSpans = name.length >= 2 ? [...text.toLowerCase().matchAll(new RegExp(name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))].map(m => ({ start: m.index!, end: m.index! + name.length })) : []
  const sents = sentences(text, dateSpans)
  const sentOf = (i: number) => sents.find(s => i >= s.start && i < s.end)!
  const qSent = qAt >= 0 ? sentOf(qAt) : null
  const co = companyTokens(company), qWords = new Set(words(q).filter(w => w.length >= 4 && !STOP.has(w) && !co.includes(w)))
  // #2608: a name's trailing words of one or two letters may be left out ("<Name> AI" is written "<Name>"), as companyOnPage reads a
  // name; unlike there, a number never may
  const long = co.reduce((n, t, i) => t.length > 2 || /\d/.test(t) ? i + 1 : n, 0), core = long ? co.slice(0, long) : co
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const mentionSource = `\\b${core.map(esc).join('[^a-z0-9]+')}(?<rest>${co.slice(core.length).reduceRight((rest, t) => `(?:[^a-z0-9]+${esc(t)}${rest})?`, '')})\\b`
  // a mention that leaves those words out and runs on into another capitalised word or a number names another company ("<Name> Capital"
  // or "<Name> 7" for "<Name> AI")
  const mentionsIn = (sent: string) => [...sent.matchAll(new RegExp(mentionSource, 'gi'))].filter(m =>
    core.length === co.length || !!m.groups?.rest || !/^[^\S\n]+[\p{Lu}\p{N}]/u.test(sent.slice(m.index! + m[0].length)))
  // the quote's own predicate: the first content word after the company's name ("opened" in "Aurora Agency opened a new office")
  const lastTok = core.length ? new RegExp(`\\b${esc(core[core.length - 1])}\\b`, 'i').exec(q) : null
  const AUX = new Set(['today', 'recently', 'officially', 'also', 'just', 'now', 'has', 'have', 'had', 'is', 'was', 'will', 'would', 'which', 'who', 'that', 'inc', 'ltd', 'llc'])
  const afterName = lastTok ? words(q.slice(lastTok.index + lastTok[0].length)).find(w => w.length >= 3 && !STOP.has(w) && !AUX.has(w)) ?? null : null
  const qCaps = new Set([...q.matchAll(/\b[A-Z][A-Za-z0-9&'’.-]*/g)].map(m => m[0].toLowerCase().replace(/[.'’]+$/, '')))
  let stamped = false, unbound = false
  for (const h of hits) {
    const before = text.slice(Math.max(0, h.index - 40), h.index).slice(-30)
    // the page's own date, not the event's - including a dateline that opens the sentence ("Announced on <day>: ...")
    if (STAMP.test(before) || NOT_EVENT.test(before) || /(?:^|[.!?:]\s*)announced(?:\s+on)?\s*$/i.test(text.slice(Math.max(0, h.index - 30), h.index))) { stamped = true; continue }
    const s = sentOf(h.index)
    let cw: Set<string>
    if (co.length > 0) {
      // Latin script: the sentence names the company by its words, and no other subject stands between its nearest mention and the day
      const sent = fold(text.slice(s.start, s.end))   // accents folded per character, so positions stay the same ("Müller" is "muller")
      const ms = mentionsIn(sent).map(m => ({ start: s.start + m.index!, end: s.start + m.index! + m[0].length }))
      if (!ms.length) {
        if (qSent && s.start === qSent.start && refersBack(text, sents, s, h.index, co, new RegExp(mentionSource, 'gi'), qCaps)) return { bound: true, why: 'stated in the evidence sentence, which continues the sentence before it about this company' }
        unbound = true; continue
      }
      const dist = (m: Span) => Math.min(Math.abs(m.start - h.index), Math.abs(m.end - h.index))
      const near = ms.reduce((a, m) => dist(m) < dist(a) ? m : a)
      if (subordinateMention(text.slice(s.start, near.start)) || /^[’']s\b/.test(text.slice(near.end)) || /^\s+(?:advises|supports|serves|represents|assists|manages)\s+(?:opened|launched|announced|hired|raised)\b/i.test(text.slice(near.end))) { unbound = true; continue }
      const between = h.index >= near.end ? text.slice(near.end, h.index) : text.slice(h.end, near.start)
      // in another sentence, the quote's own capitalised words (its places and the office it names) are not someone else
      const tail = h.index >= near.end ? text.slice(near.end, s.end) : text.slice(h.end, s.end)
      if (/\b(?:said|says|announced|reported|confirmed|revealed|noted)\s+(?:that\s+)?(?:(?:its|their|the|a|an)\s+)?(?:client|customer|partner|company|firm|business)\b/i.test(between)) { unbound = true; continue }
      if (connectiveIn(tail, between.length)) { unbound = true; continue }                // another statement starts between them
      // the quote's own capitalised words (its places, the office it names) are the company's statement, not someone else
      if (otherSubjectBetween(between, co, qCaps)) { unbound = true; continue }           // the day belongs to someone else named in between
      cw = new Set(words(sent))
    } else {
      // other scripts (no a-z words to find subjects by): the clause, split at native and English connectives, must contain the name itself
      const cl = clauses(text, s, [...dateSpans, ...nameSpans], name).find(c => h.index >= c.start && h.index < c.end) ?? s
      const clauseText = text.slice(cl.start, cl.end)
      if (!(name.length >= 2 && clauseText.toLowerCase().includes(name.toLowerCase()))) { unbound = true; continue }
      cw = new Set(words(clauseText))
    }
    if (qSent && s.start === qSent.start) return { bound: true, why: 'stated in the clause of the evidence sentence that names this company' }
    // another sentence must describe the same event: share the quote's predicate (not "closed" for "opened") and two content words
    const shared = [...qWords].filter(w => cw.has(w)).length
    if (shared >= 2 && (afterName === null || cw.has(afterName))) return { bound: true, why: 'stated in a clause naming the same company and describing the same event' }
    unbound = true
  }
  return { bound: false, why: unbound ? 'the day is stated on the page, but not for this company and event' : stamped ? 'the day appears only as a publication / update stamp' : 'no bound statement of the day' }
}

// #878 (prod matrix 14 Nov, berlin-fintech "Pliant"): the model can claim the story's publication day (2026-11-05) while the quote itself says when the
// event happened ("... announced an $80 million Series C on Nov. 4, 2026"). The claimed day rightly fails the binding above, and the lead was held
// undated although the page dates the event. This reads the days the QUOTE states and keeps one only when the SAME binding rule ties it to this company
// and event on the fetched page; two different bound days, or none, return null (undated, as before). Nothing is guessed: the day is the page's.
// Fail closed: only a quote that is ONE simple statement ending on its ONE day (oneEventOnDay), names no other year, and has no background,
// sequence, plan or deadline wording gives its day: "founded on <day>", "up from the round it raised on <day>", "will open on <day>", "hired a CFO on
// <day>, months after it raised ...", "is hiring after closing a round on <day>", "to start on / apply before <day>" all stay undated.
const NOT_THIS_EVENT = /\b(?:founded|incorporated|established|since|previous(?:ly)?|prior|earlier|last|ago|up from|will|plans?|planned|expected|scheduled|set to|aims?|intends?|upcoming|after|before|ahead|following|followed|follows|then|until|months?|weeks?|years?|start(?:s|ing)?|apply|applications?|deadline|closes|closing)\b/i
// The quote must be ONE simple statement that ends on its day: [any lead-in] <Company> <one past-tense verb> <its object, with no
// clause, relative, conjunction or second verb> on <day>[.]. "Pliant announced an $80 million Series C on Nov. 4, 2026." fits; "Pliant, which
// closed its Series B on <day>, opened ...", "... opened an office, having raised a round on <day>", "... raised a round on <day> and opened ...",
// "... announced on <day> that it had raised ...", "... filed to raise a round on <day>", "... the company confirmed on <day>" do not (council review).
const PAST_VERB = /^(?:(?:has|have)\s+)?(?:[a-z]+[^e\W]ed|won|made|held|began|broke|took|ran|built|cut|set|led|got|struck|sold|went|bought|grew|hit|rose|spent|paid)$/
const CLAUSE_WORD = /^(?:and|or|but|nor|that|which|who|whose|whom|it|they|as|when|while|once|amid|having|had|was|were|is|are|be|been|being|to|so|if|because|though|although|whereas|per|via|said|says|confirmed|according|off|heels)$/
const BACKER = /^(?:led|co-led|backed|funded|financed|underwritten)$/
const ING_NOUN = /^(?:funding|financing)$/   // other -ing nouns can be dated events of their own ("ahead of its listing on <day>")
const OBJECT_OF = /^(?:in|of|for|at|from|with|to|by|and|or|like|than|via|behind|into|on|about|against|over|under|toward|towards|including|backing|beside|besides|among)$/
function oneEventOnDay(q: string, company: string): string | null {
  const t = q.replace(/[.!]\s*$/, '')
  const at = t.toLowerCase().indexOf(normalise(company).toLowerCase())
  if (at < 0) return null   // the quote must name the company (precondition for reading what follows the name)
  // the company must be the statement's subject, not inside another subject ("The lead investor in <Company> closed a fund", "Investors backing <Company> raised")
  // ... and the lead-in before it is descriptors only: no verb, clause word or -ing word anywhere ("The VC that backed <Company> closed a fund")
  const lead = t.slice(0, at).toLowerCase().split(/[^a-z0-9'’-]+/).filter(Boolean)
  if (OBJECT_OF.test(lead[lead.length - 1] ?? '') || lead.some(w => PAST_VERB.test(w) || CLAUSE_WORD.test(w) || /ing$/.test(w))) return null
  // the first stated day ends the statement, so it is the only one (an ambiguous numeric day is then refused by eventDateBound)
  const pos = datePositions(t)
  if (pos.length === 0 || t.slice(pos[0].end).trim() !== '') return null
  const mid = t.slice(at + normalise(company).length, pos[0].index)
  const m = /^\s+(.*?)\s+on\s*$/i.exec(mid)
  if (!m || /[,;:()—–]|\s-\s/.test(m[1])) return null
  const toks = m[1].toLowerCase().split(/\s+/)
  const verbAt = toks[0] === 'has' || toks[0] === 'have' ? 1 : 0
  if (!PAST_VERB.test(toks.slice(0, verbAt + 1).join(' '))) return null
  // a backer's participle before "by" describes the object ("a round led by Acme", "backed by"), it is not a second event; "reported by" / "disclosed by"
  // date a report, so they are refused like any second verb. A few -ing nouns of the target class ("funding", "financing") are not a participle clause.
  const rest = toks.slice(verbAt + 1)
  return rest.every((w, i) => !CLAUSE_WORD.test(w) && !(PAST_VERB.test(w) && !(rest[i + 1] === 'by' && BACKER.test(w))) && !(/ing$/.test(w) && !ING_NOUN.test(w))) ? pos[0].day : null
}
export function dayStatedForEvent(pageText: string, quote: string, company: string, allowLeadingDay = false): { day: string; why: string } | null {
  const q = normalise(quote)
  if (NOT_THIS_EVENT.test(q.replace(new RegExp(normalise(company).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), ' '))) return null   // the company's own name ("Apply Digital") is no cue
  let day = oneEventOnDay(q, company)
  if (!day && allowLeadingDay && /^on /i.test(q)) {
    const dates = datePositions(q)
    const first = dates[0]
    if (dates.length !== 1 || first.ambiguous || first.index !== 3) return null
    const tail = q.slice(first.end)
    // Day-first prose often omits the comma. Still require the entire
    // unambiguous introduction and the company's name immediately after it.
    const separator = tail.startsWith(', ') ? 2 : tail.startsWith(' ') ? 1 : 0
    if (!separator || /[?!]/.test(tail)) return null
    const clause = tail.slice(separator).replace(/[.!]$/, '')
    if (!clause.toLowerCase().startsWith(normalise(company).toLowerCase() + ' ')) return null
    // Reuse the single-predicate grammar only. Bind the original, unedited
    // sentence to the fetched page below, including any surrounding context.
    day = oneEventOnDay(clause + ' on ' + q.slice(first.index, first.end), company)
    if (day !== first.day) return null
  }
  if (!day) return null
  if ([...q.matchAll(/\b(?:19|20)\d\d\b/g)].some(m => m[0] !== day.slice(0, 4))) return null   // another year named: the day may not be this event's
  const b = eventDateBound(day, pageText, quote, company)
  return b.bound ? { day, why: b.why } : null
}
