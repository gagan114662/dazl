// GetFoolish/dazl-qa#15: the conditions a request states about the companies it wants (where they are, how big they are, what kind of
// organisation they are), read once per run and by rule: no model call, nothing to reserve. Each condition is the request's OWN words
// ("in Ontario", "5 to 50 staff", "family-owned"); nothing here knows a place, an industry or a company, and nothing is judged here.
// The evidence judge (lib/discover/entail.ts) is given the list and says, per condition, whether a lead's proof shows it.
// What is read is deliberately narrow. A condition this misses is simply not checked (the run behaves as it did before); a phrase
// read by mistake is one more line the proof "does not show", never a reason to hide a lead.
//   place: "in / near / around / across / throughout / within <Capitalised words>" ("in Austin, TX", "across the UK");
//   size:  a number or range of staff, employees, people, workers or team members ("fewer than 20 employees", "200+ employees");
//   kind:  how the organisation is owned or run ("independent", "family-owned", "privately held", "VC-backed", "nonprofit").
// A phrase inside an exclusion ("excluding firms in Columbus", "not family-owned") is not a condition the lead must meet.
import { conjunction, countryName, positiveBrief } from '../scan/search-audience.ts'
import type { DiscoverProfile } from './agent.ts'

export const MAX_CONDITIONS = 4
const MAX_CHARS = 80
// A capitalised word, whole: never the first letters of a longer one ("SaaS" is not "Saa").
const NAME = "\\p{Lu}\\p{Ll}+(?:\\p{Lu}\\p{Ll}+)*(?:[-'’]\\p{L}+)*(?!\\p{L})"
// Capitalised words after "in" that are a time, not a place.
const WHEN_WORDS = '(?:January|February|March|April|May|June|July|August|September|October|November|December|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|Spring|Summer|Autumn|Fall|Winter|Series)\\b'
const WHEN = new RegExp(`^${WHEN_WORDS}`)
// Places the request joins with "or" / "and" ("in Mexico or Brazil") stay ONE condition in its own words: read apart, a lead in the
// second place would contradict the first and be held, though it is what was asked for.
const PLACE = new RegExp(`\\b(?:in|near|around|across|throughout|within|en|au|aux)\\s+(the\\s+)?((?:${NAME}|\\p{Lu}{2,4}\\b)(?:(?:,\\s*|\\s+(?:(?:or|and|et|ou|o|y|und|oder)\\s+)?)(?!${WHEN_WORDS})(?:${NAME}|\\p{Lu}{2,4}\\b)){0,3})`, 'gu')
const SIZE = /(?:\b(?:(?:fewer|less|more)\s+than|under|over|at\s+least|at\s+most|up\s+to|between)\s+)?\b\d[\d,]*k?\+?(?:\s*(?:-|–|to|and)\s*\d[\d,]*k?\+?)?[\s-]*(?:full[- ]time\s+)?(?:staff|employees?|people|person|workers|team\s+members)\b/giu
// A count of people being hired, added or let go is the signal, not the company's size.
const HEADCOUNT_EVENT = /\b(?:hir\w*|recruit\w*|add\w*|onboard\w*|seek\w*|need\w*|laid\s+off|lay\w*\s+off|cut\w*)\s+(?:\w+\s+)?$/i
const KIND = /\b(?:independent(?:ly[- ]owned)?|non-?profit|not-for-profit|bootstrapped|(?:family|privately|publicly|locally|employee|founder|owner)[- ](?:owned|held|traded|listed|run|operated|led)|\p{L}+-(?:owned|run|operated|backed|funded|held|led))\b/giu
const EXCLUDED = /\b(?:exclud\w*|except|other\s+than|skip\w*|avoid\w*|without|not|no|never)\b[^.;]*$/i

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()
export function requestConditions(brief: string, profile?: Pick<DiscoverProfile, 'where' | 'sizes'> | null, profileCarried = false): string[] {
  const query = positiveBrief(brief)
  const found: { at: number; end: number; text: string; kind: 'place' | 'size' | 'kind' }[] = []
  const stated = (at: number) => !EXCLUDED.test(query.slice(0, at))
  for (const m of query.matchAll(PLACE)) {
    const place = m[2].replace(/[,\s]+$/, '')
    // Keep the seller's wording for the existing source judge. Only accept
    // localized prepositions with known countries, never a month or an industry.
    if (/^(?:en|au|aux)\s/.test(m[0]) && !place.split(',').flatMap(part => part.split(conjunction)).every(value => countryName(value))) continue
    // An all-capitals word alone ("in IT", "in HR") is read as a place only when the request writes "the" before it and ends the phrase there.
    const acronym = /^\p{Lu}{2,4}$/u.test(place)
    if (WHEN.test(place) || (acronym && !(m[1] && /^\s*(?:$|[,.;:)]|(?:with|that|who|which|and|or|having|hiring)\b)/.test(query.slice(m.index + m[0].length))))) continue
    if (stated(m.index)) { const text = m[0].slice(0, m[0].length - (m[2].length - place.length)); found.push({ at: m.index, end: m.index + text.length, text, kind: 'place' }) }
  }
  for (const m of query.matchAll(SIZE)) if (stated(m.index) && !HEADCOUNT_EVENT.test(query.slice(0, m.index))) found.push({ at: m.index, end: m.index + m[0].length, text: m[0], kind: 'size' })
  for (const m of query.matchAll(KIND)) if (stated(m.index)) found.push({ at: m.index, end: m.index + m[0].length, text: /^\p{Lu}\p{Ll}/u.test(m[0]) ? m[0].toLowerCase() : m[0], kind: 'kind' })
  // A buyer profile the person reviewed for THIS search narrows the request (lib/discover/agent.ts); the request's own words win where
  // it states them. One carried over unreviewed from an earlier search is background only and is never a condition.
  const reviewed = profile && !profileCarried ? profile : null
  // A profile's list of places (or sizes) is a choice among them, so it is ONE condition: "Ontario or Quebec".
  const fromProfile = (kind: 'place' | 'size', list: string[] | undefined) => found.some(f => f.kind === kind) || !Array.isArray(list) ? [] : [list.filter(x => typeof x === 'string' && x.trim()).join(' or ')]
  // Two conditions the request joins with "or" ("independent or family-owned", "in Ohio or in Texas") are one, in its own words.
  const joined: typeof found = []
  for (const f of found.sort((a, b) => a.at - b.at)) {
    const last = joined.at(-1)
    const gap = last ? query.slice(last.end, f.at) : ''
    const placeList = last?.kind === 'place' && f.kind === 'place' && /^\s*,?\s*(?:et|ou|y|o|und|oder)\s+$/.test(gap)
    if (last && (placeList || /^\s*,?\s*or\s+$/.test(gap))) joined[joined.length - 1] = { ...last, end: f.end, text: `${last.text}${gap}${f.text}` }
    else if (!last || f.at >= last.end) joined.push(f)
  }
  const all = [...joined.map(f => f.text), ...fromProfile('place', reviewed?.where), ...fromProfile('size', reviewed?.sizes)]
  const out: string[] = []
  for (const raw of all) {
    // One too long to keep whole is not checked: cut short it would no longer be what was asked (a list would lose its later choices).
    const text = squash(raw)
    if (text && text.length <= MAX_CHARS && !out.some(o => o.toLowerCase() === text.toLowerCase()) && out.length < MAX_CONDITIONS) out.push(text)
  }
  return out
}
