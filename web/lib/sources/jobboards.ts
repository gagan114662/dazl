import { US_CITY_RANKS, US_COUNTY_SHORT_NAMES } from './us-city-ranks.ts'
import { knownPlace, countryOfName, isAmbiguous, sameName, type PlaceResolution } from '../geo/place-registry.ts'
import { placePhrasesIn, beginningsOf, type PlacePhrase } from '../geo/place-phrases.ts'
import { STATES } from './us-states.ts'
import type { Evidence, SourceAdapter, SafeGet } from './types.ts'
import { decodeText } from './rss.ts'
import { norm } from '../scan/evidence.ts'
import { countriesIn, resolveSegment, regionOf, regionsIn, countryOfRegion, countryFromField } from '../scan/countries.ts'
import { parseWindowDays } from '../scan/window.ts'
import { rolePhrases } from '../search/direct-queries.ts'
import { domainSlug } from '../signals/entity-match.ts'
import { postingDay } from './ats-posting.ts'

// Public job-board JSON (Greenhouse, Ashby, Lever). Evidence only: a posting says a company is hiring a role in a state.
// It is not proof of a need; the normal verifier still checks every lead against the cited page.
// Dates: Greenhouse `first_published`, Ashby `publishedAt` and Lever `createdAt` only. `updated_at` is never used as the posting date.
// Only the documented API hosts (Greenhouse, Ashby, Lever, plus the Hacker News Algolia host for discovery) are ever requested, and only for board tokens that pass a strict pattern.
export { STATES }
const WINDOW_DAYS = 90
const MAX_DETAIL = 3 // per Greenhouse board
const MAX_BOARDS = 10
const MAX_GUESS_COMPANIES = 6 // companies whose boards are probed by slug guess, 3 boards each
export const jobBoardsLimits = { budgetMs: 12_000, pageMs: 8_000 } // stop STARTING requests after this; each request is hard-bounded at 10 s, so 12 + 10 < the 25 s adapter deadline
// The sales / go-to-market role family by title. Word-bounded, so "Senior SaaS Engineer" and "Sales Tax Accountant" style accidents are judged by the later gates, not widened here.
export const SALES_TITLE = /\b(?:sales|account\s+(?:executive|manager|director)s?|sdrs?|bdrs?|business\s+development|go[-\s]to[-\s]market|gtm|revenue(?:\s+operations)?|revops)\b/i
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const GENERIC = new Set(['hiring', 'roles', 'role', 'jobs', 'job', 'open', 'openings', 'positions', 'position', 'team', 'remote'])

export function stateIn(query: string): string | null {
  const q = query.toLowerCase()
  for (const [, name] of Object.entries(STATES)) if (new RegExp(`\\b${name.toLowerCase()}\\b`).test(q)) return name
  return null
}
// The place a request names, most specific first: a CITY (London, New York City), then a US state, then a bare COUNTRY (UK).
// Specific wins because "London UK" is a London request (not all of the UK) and "New York City" is not the whole state of New York.
// Postings are matched on their own location text; "Remote" or an empty location never matches (a place must be named). A request
// naming no place gets no boards (never every place). A city never widens to its country/state: Manchester is not London, Albany is
// not NYC, "Remote - United Kingdom" is not London. A country request accepts any UK location, which is what it asked for.
// A location counts for LONDON only when the text starts with London (optionally Greater/Central/North/South/West London, or "East London" only
// with a UK marker) and every other component is a UK marker or a work-mode word: "East London, South Africa", "London, Ontario",
// "London, Kentucky", "Londonderry" are all out. NYC the same way: it must START with New York / NYC / a borough and carry nothing but a
// New York/US marker after it ("New York State, USA", "Albany, New York", "Buffalo, NY" are out).
const WORK = '(?:hybrid|on-?site|onsite|hq|head\\s*office|office)' // "remote" is deliberately absent: a remote posting is not located in the city
const SEP = '\\s*[,;\\-\\u2013|/]\\s*'
const UKM = '(?:london|uk|u\\.k\\.|united kingdom|england|gb|great britain|greater london)'
// A parenthetical is place text too: it must be made only of markers that agree with the city ("London (UK)", "New York (NY, USA)"),
// never "London (Ontario, Canada)" or "New York (State, USA)".
const UK_ITEM = `(?:${UKM}|${WORK})`
const NY_ITEM = `(?:(?:ny|new york|usa|us|united states|${WORK})(?:\\s+\\d{5}(?:-\\d{4})?)?|\\d{5})`
const parens = (item: string) => `(?:\\s*\\(\\s*${item}(?:${SEP}${item})*\\s*\\))?`
const LONDON_OK = new RegExp(`^\\s*(?:${WORK}${SEP})?(?:(?:greater|central|north|south|west)\\s+london|london|east\\s+london(?=${SEP}${UKM}\\b))(?:\\s+(?:area|metro(?:politan)?\\s+area))?${parens(UK_ITEM)}(?:${SEP}${UK_ITEM})*${parens(UK_ITEM)}\\s*$`, 'i')
const NYC_OK = new RegExp(`^\\s*(?:${WORK}${SEP})?(?:new york(?:\\s+city)?|nyc|manhattan|brooklyn|queens|the bronx|bronx|staten island)${parens(NY_ITEM)}(?:${SEP}${NY_ITEM})*${parens(NY_ITEM)}\\s*$`, 'i')
// #1205: "London, Ontario" / "London, ON" / "London, Indiana" / "London, WV" are NOT the UK's London (they were answered with UK postings). A London
// qualified by ANY place outside the UK is left to the other resolvers (London, IN is a US city; London, Ontario a Canadian one): the qualifier
// is read by the same resolvers the rest of the place code uses (a country, a US state, a Canadian province), never a list of names here.
// A full name may follow with or without a comma ("London Ontario"); a qualifier in parentheses or after a slash or bar counts as one after a comma
// or dash ("London (Ontario)", "London/Ontario", "London | ON", "London \u2013 Ontario"). A London so qualified is never the UK's; whether it then
// resolves to its own place is up to the other resolvers ("London, Ontario" does; "London Ontario" and "London (Ontario)" resolve none and the
// job boards name why).
// A two-letter code counts after a comma / parenthesis in capitals ("London, IN hiring"), in any case when it closes its clause ("london, ky";
// an abbreviation with a period counts only capitalised, so "london, ky." resolves no place and fails closed),
// and with no comma only in capitals closing its clause ("London ON"): never the word "in" of "London in 2025". An abbreviation no resolver
// reads and no UK marker ("London, Ky.", "London, W.Va.") is a qualifier too: the London is not taken for the UK's, and the job boards then
// name why they could not place it.
function nonUkLondon(q: string): boolean {
  // a word runs through its digits, so a UK postcode ("NE1 4AB") is never read as a state code ("NE")
  for (const m of q.matchAll(/\blondon\b\s*([,(|/\u2013\u2014\u2212-]\s*\(?)?\s*([\p{L}\p{N}.'-]+(?:\s+[\p{L}\p{N}.'-]+){0,2})/giu)) {
    const qualified = !!m[1], words = m[2].split(/\s+/)
    const closes = (n: number) => n === words.length && /^\s*(?:$|[,.;:()!?/|\u2013-])/.test(q.slice((m.index ?? 0) + m[0].length))
    for (let n = words.length; n >= 1; n--) {
      const raw = words.slice(0, n).join(' '), seg = raw.replace(/\.$/, '').replace(/-based$/i, '') // "Ontario-based" names Ontario
      if (/\p{N}/u.test(seg)) continue // a postcode or a year is no state, province or country ("in 2025" is not Indiana)
      // an abbreviation ("Ky.", "W.Va.", "Ont.") right after the comma: a non-UK one is a qualifier, a UK one ("Eng.") is not, and one no resolver
      // reads is not taken for the UK either
      // Only a capitalised one that does not run into a name or number: "e.g.", "etc.", "St. Albans", "Inc. 500" are not qualifiers.
      if (n === 1 && qualified && /^\p{Lu}[\p{L}.]{1,5}$/u.test(raw) && raw.endsWith('.') && !/^[\p{Lu}\p{N}]/u.test(words[1] ?? '')) {
        const c = resolveSegment(seg, true), r = regionOf(seg), bare = seg.replace(/\./g, '').toLowerCase()
        if (c ? !ukMarker(c) : r ? !ukMarker(countryOfRegion(r)) : !UKM.slice(3, -1).split('|').some(w => w.replace(/\\/g, '').startsWith(bare))) return true
        continue
      }
      if (seg.length <= 2 && !(qualified ? /^[A-Z]{2}$/.test(seg) || closes(n) : /^[A-Z]{2}$/.test(seg) && closes(n))) continue
      if (seg.length === 3 && !qualified && /^[A-Z]{3}$/.test(seg)) continue // a capitals code ("ONT") only after a comma
      const country = resolveSegment(seg, true), region = regionOf(seg)
      // a country CODE ("US", "UAE") qualifies London only when its clause ends there: in "London, US startups" it describes the startups
      if (country && seg.length <= 3 && !closes(n)) continue
      if (country) { if (!ukMarker(country)) return true; continue }
      if (region) { if (!ukMarker(countryOfRegion(region))) return true; continue }
    }
  }
  return false
}
// #1205: a city that shares its name with a built-in city place (London) is that other city only when a posting names its own state,
// province or country, and never for a remote posting: "London EC2A 2BB", "City of London", "Remote - London" are the UK's London.
const namesakeOfBuiltIn = (city: string): boolean => CITY_PLACES.some(c => norm(c.name) === norm(city))
const CITY_PLACES: { ask: { test: (q: string) => boolean }; name: string; shared?: true; ok: (l: string) => boolean }[] = [
  { ask: { test: q => /\blondon\b/i.test(q) && !nonUkLondon(q) }, name: 'London', shared: true, ok: l => LONDON_OK.test(l) },
  // "New York" alone is the state (stateIn). "New York, NY" / "New York, New York" / "New York City" / "NYC" / a borough name the city.
  { ask: /\b(?:new york city|nyc|manhattan|brooklyn|queens|bronx|staten island|new york,\s*(?:ny|new york))\b/i, name: 'New York City', ok: l => NYC_OK.test(l) },
]
const COUNTRY_PLACES: { ask: RegExp; name: string; ok: (l: string) => boolean }[] = [
  { ask: /\b(?:united kingdom|great britain|england|uk)\b/i, name: 'United Kingdom', ok: l => /\b(?:united kingdom|england|scotland|wales|great britain|u\.k\.|uk|gb)\b/i.test(l) },
]
// #1205: a place text (a qualifier, or a country code such as "GB") names the UK when the built-in UK places read it as theirs: the UK London's own
// markers ("London, UK", "London, GB") or the United Kingdom place ("Scotland", "Wales"). No country is spelled here: the built-in places define it.
function ukMarker(t: string): boolean { return LONDON_OK.test(`London, ${t}`) || COUNTRY_PLACES.some(c => c.ok(t)) }
export interface Place { name: string; country?: string; ok: (...locs: (string | undefined)[]) => boolean }
const placeOf = (c: { name: string; country?: string; ok: (l: string) => boolean }): Place => ({ name: c.name, ...(c.country ? { country: c.country } : {}), ok: (...l) => l.some(x => !!x && c.ok(x)) })
// Any other "<City>, <Country>" in the request (Toronto, Canada / toronto canada / Cambridge, UK / Gurugram India): a posting is in the place when its location names the city as a whole word, in any
// letter case, and does not name a different country. A city is taken from the words right before a country name when they are separated from it by a comma, follow "in / at / near / from", or are all
// capitalized ("Berlin Germany"); a bare lowercase noun before a country ("dentists UK") is not a city. The CITY stays the place: "Cambridge, UK" is Cambridge, not the whole United Kingdom.
const STOP = new Set(['in', 'at', 'near', 'from', 'of', 'the', 'a', 'an', 'and', 'or', 'for', 'with', 'to', 'by', 'find', 'hiring', 'hire', 'hires', 'startups', 'startup', 'companies', 'firms', 'firm', 'agencies', 'agency', 'based', 'new', 'recruiting', 'sales', 'staff', 'b2b', 'saas'])
const LEAD_IN = new Set(['in', 'at', 'near', 'from'])
export function genericPlace(query: string): Place | null {
  const toks = query.match(/[\p{L}\p{M}'\u2019.-]+|,/gu) ?? []
  for (let i = 0; i < toks.length; i++) {
    let country: string | null = null, province: string | null = null
    for (let n = Math.min(4, toks.length - i); n >= 1 && !country; n--) { if (toks.slice(i, i + n).includes(',')) continue; const c = resolveSegment(toks.slice(i, i + n).join(' '), true); if (c) country = c }
    // #1205: a Canadian province after a comma ("Toronto, Ontario", "London, ON") names the city's country (Canada). Only after a comma, and a code only in capitals,
    // so the word "on" in "startups on the hunt" is never a province.
    if (!country && toks[i - 1] === ',') for (let n = Math.min(4, toks.length - i); n >= 1 && !country; n--) {
      const seg = toks.slice(i, i + n); if (seg.includes(',')) continue
      const text = seg.join(' '), r = regionOf(text)
      if (r?.startsWith('CA-') && (text.length > 2 ? /^\p{Lu}/u.test(text) : /^[A-Z]{2}$/.test(text))) { country = 'CA'; province = r }
    }
    if (!country) continue
    let j = i - 1; const comma = toks[j] === ','; if (comma) j--
    const words: string[] = []
    while (j >= 0 && toks[j] !== ',' && words.length < 3 && !STOP.has(toks[j].toLowerCase())) { words.unshift(toks[j]); j-- }
    if (words.length === 0) continue
    const lead = j >= 0 ? toks[j].toLowerCase() : ''
    const allCap = words.every(w => /^\p{Lu}/u.test(w))
    if (!(comma || LEAD_IN.has(lead) || allCap)) continue
    const city = words.join(' ')
    const p = cityCountryPlace(city, country, province); if (!p) continue
    return p
  }
  return null
}
// A city of a non-US country (ISO alpha-2), optionally in one region of it (a Canadian province, a UK constituent country): a posting is in it when its
// location names the city as a whole word and names no other country, no region of another country (or another region), and is not a UK London
// location when the city is not.
// genericPlace reads the city from the request's words; boardPlaceOf (#1395) gets it from the request plan.
export function cityCountryPlace(city: string, country: string, region: string | null = null): Place | null {
  const key = norm(city); if (key.length < 3) return null
  const re = new RegExp(`(^| )${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`), namesake = namesakeOfBuiltIn(city)
  const ok = (...locs: (string | undefined)[]) => locs.some(l => {
    if (!l) return false
    if (!re.test(norm(l))) return false
    const named = countriesIn(l); if (!(named.length === 0 || named.every(c => c === country))) return false
    if (!ukMarker(country) && LONDON_OK.test(l)) return false // #1205: a UK London location ("Greater London", a bare "London") is not a London elsewhere
    // #1205: a location naming a state / province of ANOTHER country is another place ("Cambridge, MA" is not Cambridge, UK); a city read from
    // its province ("London, Alberta") is in that province, so a posting naming another one ("London, ON") is not it
    const regions = regionsIn(l)
    if (!regions.every(r => countryOfRegion(r) === country && (!region || r === region))) return false
    if (namesake && (/\bremote\b/i.test(l) || (named.length === 0 && regions.length === 0))) return false
    return true
  })
  return { name: city.trim(), country, ok }
}
// #1095 (live staging trial, 2026-11-13): "Austin B2B SaaS companies hiring their first account executive", whose profile resolved the place
// to "Austin, TX", named no place this function knew (a US city is neither London/NYC, a state name nor "<City>, <Country>"), so the free
// job-board source never ran and the trial's only readable, dated hiring evidence was never read. A US "<City>, <ST>" or
// "<City>, <State name>" is that CITY: a posting is in it when its location names the city as a whole word and names no other US state.
// The city never widens to its state (Dallas, TX is not Austin, TX).
// Review at 54953a0a: a capitalised phrase before ", <State>" is NOT assumed to be a city ("Dentists, Ohio", "Series B Fintechs, California"
// and "Sales Manager, Texas" name the state). A city is read only in one unambiguous shape: right after "in" / "near" / "around"
// ("account executives in Austin, TX"; a profile place is read as "in <place>" by the runner). Anything else falls through to the state.
const CITY = String.raw`((?:[A-Z][\p{L}'-]+|St\.)(?:\s+(?:[A-Z][\p{L}'-]+|St\.)){0,3})\s*,\s*([A-Z]{2}|[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)`
const CITY_AFTER = new RegExp(`\\b(?:in|near|around)\\s+${CITY}(?=$|[\\s,.;)])`, 'gu')
// a second city joined on: its region must be a real state (abbreviation or name), so "TX, Dallas" in "Austin, TX, Dallas, TX" is not read as a city
const STATE_RE = `(?:${[...Object.keys(STATES), ...Object.values(STATES)].sort((x, y) => y.length - x.length).join('|')})`
const CITY_MORE = new RegExp(`(?:\\band\\s|\\bor\\s|[&,;/])\\s*((?:[A-Z][\\p{L}'-]+|St\\.)(?:\\s+(?:[A-Z][\\p{L}'-]+|St\\.)){0,3})\\s*,\\s*(${STATE_RE})(?=$|[\\s,.;)])`, 'gu')
export function usCityPlace(text: string): Place | null {
  // a request naming two different cities is never narrowed to its first one (the same rule the runner applies to a profile)
  const found = new Map<string, Place>()
  for (const m of text.matchAll(CITY_AFTER)) { const p = cityPlaceOf(m[1], m[2]); if (p) found.set(p.name, p) }
  // "in Austin, TX and Dallas, TX", "in Austin, TX, Dallas, TX": a city joined on with and / or / & / , / ; / slash is a second city of the same request
  if (found.size) for (const m of text.matchAll(CITY_MORE)) { const p = cityPlaceOf(m[1], m[2]); if (p) found.set(p.name, p) }
  return found.size === 1 ? [...found.values()][0] : null
}
function cityPlaceOf(cityIn: string, region: string): Place | null {
  const abbr = STATES[region] ? region : Object.keys(STATES).find(k => STATES[k].toLowerCase() === region.toLowerCase())
  if (!abbr) return null
  const city = cityIn.trim(), key = norm(city)
  if (key.length < 3 || STATES[abbr].toLowerCase() === key || /\bremote\b/i.test(city)) return null
  const re = new RegExp(`(^| )${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`)
  // another state is read from the location with the city itself removed ("Kansas City, MO" names no Kansas); a non-US country ("San Jose, Costa Rica")
  // or a remote posting ("Remote - Austin, TX": not located in the city, the same rule as London/NYC) is never this city
  const cityRe = new RegExp(city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  const otherState = (l: string) => { const rest = l.replace(cityRe, ' '); return Object.entries(STATES).some(([a, name]) => a !== abbr && (new RegExp(`,\\s*${a}\\b`).test(rest) || new RegExp(`\\b${name}\\b`, 'i').test(rest))) }
  // #1205: a location the UK London place claims ("Greater London", a bare "London") is in the UK, even when it names no country
  const foreign = (l: string) => countriesIn(l).some(c => c !== 'US') || LONDON_OK.test(l)
  // #1205: a Canadian province is another country too ("London, ON" is not London, KY)
  const otherRegion = (l: string) => regionsIn(l).some(r => countryOfRegion(r) !== 'US')
  // #1205: a namesake of a built-in city place ("London, KY") must name its own state: "London EC2A 2BB" names none and is the UK's
  const ownState = (l: string) => !namesakeOfBuiltIn(city) || regionsIn(l).includes(`US-${abbr.toLowerCase()}`)
  return { name: `${city}, ${abbr}`, ok: (...locs) => locs.some(l => !!l && re.test(norm(l)) && !/\bremote\b/i.test(l) && !otherState(l) && !foreign(l) && !otherRegion(l) && ownState(l)) }
}
// #1095 (live staging check of the merged #1155, 2026-11-13): a brand-new trial account's dazl-inferred profile stores its place WITHOUT a state
// (job 64a0f578: where ["Austin"], country "US"), and placeIn("in Austin") names no place, so the board source never ran for exactly the
// first-session customer. A profile place that is a bare US city name resolves to the MOST POPULOUS US place of that name (US Census Vintage 2022
// estimates, lib/sources/us-city-ranks.ts) when it is at least 3 times the next one: Austin is Austin, TX (974,447 against 26,208 in MN), while
// Springfield (MO 170,067 / MA 154,064 / IL 113,273) is ambiguous and names no place. Only for a profile that says it is US (country).
let CITY_RANKS: Map<string, { city: string; abbr: string; pop: number }[]> | null = null
const rankKey = (s: string) => s.toLowerCase().replace(/\./g, '').replace(/\bsaint\b/g, 'st').replace(/\s+/g, ' ').trim()
const COUNTY_SHORT_NAMES = new Set(US_COUNTY_SHORT_NAMES.map(rankKey))
function cityRanks(): Map<string, { city: string; abbr: string; pop: number }[]> {
  if (!CITY_RANKS) {
    CITY_RANKS = new Map()
    for (const row of US_CITY_RANKS) { const [city, abbr, pop] = row.split('|'); const k = rankKey(city); const l = CITY_RANKS.get(k) ?? []; l.push({ city, abbr, pop: Number(pop) }); CITY_RANKS.set(k, l) }
    for (const l of CITY_RANKS.values()) l.sort((a, b) => b.pop - a.pop)
  }
  return CITY_RANKS
}
// #1395: whether the census list (lib/sources/us-city-ranks.ts) has a place of this name in this state ("Austin" in TX: yes; "Fintech" in CA: no).
export const isUsCensusPlace = (city: string, abbr: string): boolean => (cityRanks().get(rankKey(city)) ?? []).some(r => r.abbr === abbr)
export function bareUsCity(name: string): { city: string; abbr: string } | null {
  const raw = name.trim()
  if (!/^[A-Z][\p{L}.'-]*(?:\s+[A-Z][\p{L}.'-]*){0,3}$/u.test(raw)) return null   // one place name, not a phrase or a list
  const key = rankKey(raw)
  if (COUNTY_SHORT_NAMES.has(key)) return null
  const l = cityRanks().get(key); if (!l?.length) return null
  if (l[1] && l[0].pop < 3 * l[1].pop) return null
  return { city: l[0].city, abbr: l[0].abbr }
}
// The place text a profile's `where` entry names for the board source, or null: what placeIn reads from "in <entry>", else (a US profile only)
// a bare US city written with its state, so the request the board source reads is one placeIn resolves ("... in Austin, TX").
// `text` is what is appended to the request (an entry placeIn already reads is appended AS WRITTEN: a Place's name is not always readable back, "Toronto, Canada" names
// the place "Toronto", which placeIn does not resolve alone: review at ca63ac3a, 8 non-US shapes lost the board source); `name` is the place's identity, the de-dupe key.
// #1205 review (F1): a bare listed world city ('Vancouver') is read in the PROFILE's country when one is set: a US profile's 'Vancouver' is Vancouver, WA
// (the US-city fallback below), never Vancouver, Canada; a profile in a third country gets no place (the run names the city as unplaceable).
// #1205: a profile's country is a FIELD: an ISO code ("IE", "DE", "CA" = Canada) is read as one, as are names ("Ireland")
const countryCode = (c: string): string | null => countryFromField(c)
export function profilePlace(where: string, country?: string | null): { text: string; name: string } | null {
  const isUs = /^(?:u\.?s\.?(?:a\.?)?|united states(?: of america)?)$/i.test((country ?? '').trim())
  const listed = CITY_PLACES.some(c => c.ask.test(`in ${where}`)) ? null : bareCityCountry(where)   // a built-in place keeps its own reading below
  const own = country && country.trim() ? countryCode(country) : null
  const foreign = !!listed && !!own && listed !== own
  const direct = foreign ? null : placeIn(`in ${where}`)
  // #1205: a profile in another country never reads a BARE shared city name as the built-in city: a Canadian or US profile's "London" is not the
  // UK's London (no place: the job boards name why). Only the bare name of a city other places share (`shared`): "London, UK" or "New York City"
  // name their place whatever the profile's country, and a London written with its province or state resolves above as that London.
  const builtIn = direct && CITY_PLACES.find(c => c.name === direct.name && c.ask.test(`in ${where}`))
  // a profile country that is set but cannot be read ("Irelnd") fails closed too: only an unset or a recognised home country keeps the bare name
  // A country the built-in places read as the city's own, as a code or a phrase ("GB", "England, UK", "Great Britain (UK)"), keeps it.
  // Every part must be the city's own country, code or region: "US, UK" or "Canada (UK)" also names another country and is not a UK home.
  // A work-mode part ("UK, Hybrid", "Office, UK") says nothing about the country and is left out; at least one part must remain.
  const parts = (country ?? '').split(/[,()]/).map(x => x.trim()).filter(x => x.replace(new RegExp(WORK, 'gi'), '').replace(/[\s;|/\u2013\u2014-]+/g, ''))
  // Each part is read by the country resolver as a whole ("England", "U.K.", "GB"): "New South Wales", "New England" or a work-mode word
  // ("Office") only contain a UK word and are not a UK home.
  // (or the built-in place reads "<name>, <part>" as its own location: "Greater London, UK", "London, UK" as a profile's country)
  const home = !!builtIn && parts.length > 0 && parts.every(part => builtIn.ok(`${builtIn.name}, ${part}`) || ukMarker(countryFromField(part) ?? '-'))
  if (builtIn?.shared && country?.trim() && !home && norm(where) === norm(builtIn.name)) return null // its own country's code is one of its locations ("London, GB")
  // a bare city read with its region ("Austin" -> the place "Austin, TX") is written that way, so the next reader needs no lookup
  if (direct) return { text: direct.name.toLowerCase().startsWith(`${where.trim().toLowerCase()},`) ? direct.name : where.trim(), name: direct.name }
  if (!isUs) return null
  const b = bareUsCity(where); if (!b) return null
  const text = `${b.city}, ${b.abbr}`, p = placeIn(`in ${text}`)
  return p ? { text, name: p.name } : null
}
export const profilePlaceText = (where: string, country?: string | null): string | null => profilePlace(where, country)?.text ?? null
// A profile listing a city AND its state ("Austin", "Texas") names one place: the state entry is absorbed by the city entry of that state.
export function absorbStates(places: string[]): string[] {
  return places.filter(p => { const abbr = Object.keys(STATES).find(a => STATES[a] === p); return !(abbr && places.some(q => q !== p && q.endsWith(`, ${abbr}`))) })
}
export function placeIn(query: string): Place | null {
  for (const c of CITY_PLACES) if (c.ask.test(query)) {
    const state = stateIn(c.name)
    const region = state ? regionOf(state) : null
    const countryPlace = COUNTRY_PLACES.find(candidate => c.ok(`${c.name}, ${candidate.name}`))
    const country = region ? countryOfRegion(region) : countryFromField(countryPlace?.name)
    return placeOf({ ...c, country: country ?? undefined })
  }
  const us = usCityPlace(query); if (us) return us
  const st = stateIn(query)
  if (st) return { name: st, ok: (...l) => locationInState(st, ...l) }
  // A named city with its country ("Cambridge, UK") is that CITY, so it is tried before the bare-country place, which would widen it to the whole country.
  const g = genericPlace(query); if (g) return g
  const w = worldCityPlace(query); if (w) return w
  for (const c of COUNTRY_PLACES) if (c.ask.test(query)) return placeOf(c)
  return null
}
// #1395: the board place from the REQUEST PLAN's places (lib/scan/request-plan.ts: read once by the model, every place grounded in the request), not
// from the request's words. Each plan place is resolved by the EXISTING resolvers, exactly as a profile place is (profilePlace, then placeIn on its
// text): the plan says WHICH words of the request are the place, the resolvers and their data say what place those words are. The plan's country is
// never used to pick the place. The profile's country and place entries are used only as the profile place reading always uses them (a bare US
// city for a US profile; a bare shared name never for another country's profile; the profile writing the SAME city with its country).
// Fails closed with the run's existing skip reasons: no place, several places, a region or country the board source cannot place, a "city" no data
// knows in its state (an industry or team word is never a city, and an unknown city is never widened to its state).
// The plan type is structural here (lib/scan/request-plan.ts PlanPlace) so the source layer does not import the scan layer.
export type BoardPlace = { place: Place } | { reason: string }
type PlanPlaceIn = { text: string; city: string | null; region: string | null; country: string | null }
export interface BoardContext { country?: string | null; where?: readonly string[] }
type Resolved = { place: Place; input: string } | { reason: string }
// PM ruling 2026-11-22: a request that names no place still reads the job boards - on the ICP's country when one is set, else anywhere.
// A posting is in the country when a segment of its location is that country, or a region (US state, Canadian province ...) of it. A
// posting with no readable location is not in it (never assumed).
export function countryPlace(code: string): Place | null {
  const c = countryFromField(code)
  if (!c) return null
  // Qodo #1556: "Remote, United States or Austin, Texas HQ" and "Virtual - California (Bay Area)" are split on "or" and " - ", and work-mode
  // / HQ words are dropped; Australian states (no AU in regionOf) are read here: full names, or an abbreviation with its 4-digit postcode.
  const AU = /^(?:new south wales|victoria|queensland|western australia|south australia|tasmania|northern territory|australian capital territory|(?:nsw|vic|qld|wa|sa|tas|nt|act)\s+\d{4})$/i
  const segOk = (raw: string) => {
    const seg = raw.replace(/\b(?:hq|headquarters|remote|virtual|hybrid|on-?site|office|bay area)\b/gi, ' ').replace(/\s+/g, ' ').trim()
    if (!seg) return false
    if (c === 'AU' && AU.test(seg)) return true
    const r = regionOf(seg)
    return resolveSegment(seg, true) === c || countriesIn(seg).includes(c) || (!!r && countryOfRegion(r) === c)
  }
  const inIt = (loc: string) => loc.split(/[,;/|()]+|\s+or\s+|\s+[-–]\s+/i).map(s => s.trim()).filter(Boolean).some(segOk)
  return { name: c, ok: (...locs) => locs.some(l => typeof l === 'string' && !!l && inIt(l)) }
}
export const ANYWHERE: Place = { name: '', ok: () => true }
export function boardPlaceOf(places: readonly PlanPlaceIn[], ctx: BoardContext = {}): BoardPlace {
  if (places.length === 0) return { reason: 'skipped_no_place' }
  const built = places.map(p => boardPlaceOne(p, ctx))
  if (places.length > 1) {
    // two places are one only when each resolved place takes the other's text ("Toronto" and "Toronto, Canada"); "Cambridge, UK" and
    // "Cambridge, Canada" are two. Several places are never narrowed to one of them.
    const ok = built.filter((b): b is { place: Place; input: string } => 'place' in b)
    const one = ok.length === built.length && ok.every(b => b.place.name === ok[0].place.name && b.place.ok(ok[0].input) && ok[0].place.ok(b.input))
    return one ? { place: ok[0].place } : { reason: `skipped_no_place:several:${clean(places.slice(0, 3).map(p => p.text).join(', '))}` }
  }
  const b = built[0]
  return 'place' in b ? { place: b.place } : b
}
function boardPlaceOne(p: PlanPlaceIn, ctx: BoardContext): Resolved {
  const region = p.region ? regionOf(p.region) : null
  if (p.region && !region) return { reason: `skipped_no_place:region:${clean(p.region)}` }   // a region the board source cannot read is never dropped (that would widen)
  const city = p.city?.trim() || null
  // a "city" of a US state must be a place the census data lists in that state, or one a built-in place reads alone ("Brooklyn")
  const state = region ? Object.keys(STATES).find(a => regionOf(a) === region) ?? null : null
  if (state && city && !isUsCensusPlace(city, state) && !CITY_PLACES.some(c => c.ask.test(`in ${city}`))) return { reason: `skipped_no_place:city:${clean(p.text)}` }
  // with no city, only the region is read ("Fintech, California" with no city is California). A city of a US state is read as the census place
  // "<City>, <ST>", however the state was written ("Austin, texas" is the city of Austin: Qodo High on #1527).
  const input = city ? (state ? `${city}, ${state}` : p.text) : p.region ?? p.text
  // a bare request city is read from the profile only when every profile entry naming that city names ONE place (Qodo High on #1527:
  // "Cambridge, Ontario" and "Cambridge, UK" in one profile hold the boards, whichever comes first)
  const direct = profilePlace(input, ctx.country)
  let read = direct
  if (!direct && city) {
    const sames = (ctx.where ?? []).filter(w => w.includes(',') && norm(w.split(',')[0]) === norm(city))
      .map(w => profilePlace(w, ctx.country)).filter((x): x is { text: string; name: string } => !!x)
      .map(x => ({ x, at: placeIn(`in ${x.text}`) })).filter((y): y is { x: { text: string; name: string }; at: Place } => !!y.at)
    if (sames.some(a => !(a.at.name === sames[0].at.name && a.at.ok(sames[0].x.text) && sames[0].at.ok(a.x.text)))) return { reason: `skipped_no_place:ambiguous:${clean(city)}` }
    read = sames[0]?.x ?? null
  }
  const resolved = read ? placeIn(`in ${read.text}`) : null
  if (!read || !resolved) return { reason: placeSkipReason('', [input]) }
  // a city is never widened to its state: a city read that resolves only to the whole state holds (an unread city is not the state)
  if (city && Object.values(STATES).includes(resolved.name) && !CITY_PLACES.some(c => c.name === resolved.name)) return { reason: `skipped_no_place:city:${clean(p.text)}` }
  // a written region is kept: a location naming another region of it is not this place ("Manchester, Wales" is never the English Manchester)
  const place: Place = region ? { name: resolved.name, ok: (...l) => l.some(x => !!x && resolved.ok(x) && regionsIn(x).every(r => r === region)) } : resolved
  return { place, input: read.text }
}
// A bare city ("in Tallinn", a profile place "Mumbai") is read from what the place resolver answered for it (lib/geo/place-registry.ts:
// a free map lookup the scan makes for the places its request names, before it reads anything). No city is listed here, so every city
// on earth is handled alike, and a name the resolver has not answered for is an unknown word, whichever city it is.
//   - the name must be a place below a country and a state;
//   - in running text it must be a prominent place of that name (a small place needs its region or country written); a place FIELD
//     (the whole text is the name) is taken as written;
//   - a name two places share about equally names no place: it needs its region or country written (placeSkipReason says so).
const BARE_TEXT_MIN_PROMINENCE = 0.4
type BareCity = { text: string; r: PlaceResolution }
function bareCity(ph: PlacePhrase): BareCity | null {
  for (const text of ph.field ? [ph.text] : beginningsOf(ph.text)) {
    const r = knownPlace(text); if (!r) continue
    const p = r.place
    if (p.kind === 'country' || p.kind === 'other' || !p.country_code) return null
    if (p.kind === 'region') return null   // a state, a province or a named area is never a city
    if (!ph.field && p.importance < BARE_TEXT_MIN_PROMINENCE) return null
    return { text, r }
  }
  return null
}
const samePlace = (a: BareCity, b: BareCity) => a.r.place.country_code === b.r.place.country_code && sameName(a.r.place, b.r.place)
function bareCitiesIn(text: string): (BareCity & { qualified: boolean })[] {
  const out: (BareCity & { qualified: boolean })[] = []
  const phrases = placePhrasesIn(text)
  phrases.forEach((ph, i) => {
    const c = bareCity(ph); if (!c || out.some(o => samePlace(o, c))) return
    // qualified: a comma follows, or the next name is a region or a country ("<City>/<Province>", "<City> or <Country>"): the name is not on its own
    const next = phrases[i + 1]?.text
    out.push({ ...c, qualified: ph.qualified || (!!next && (!!regionOf(next) || !!resolveSegment(next, true))) })
  })
  return out
}
// A region the tables can write after the city ("Ontario", "Texas", "England"): the city is then read with it, by the same code that reads
// "<City>, <Region>" in a request. Elsewhere the city is read in its country.
function placeOfBare(c: BareCity): Place | null {
  const p = c.r.place
  const region = p.region && regionOf(p.region) ? p.region : null
  if (region) return isAmbiguous(c.r) ? null : placeIn(`in ${c.text}, ${region}`)
  return countryOfName(c.r) ? cityCountryPlace(c.text, p.country_code!) : null
}
// The country a bare city stands in (ISO code), or null: not a known city, or a name two countries share about equally.
const bareCityCountry = (name: string): string | null => {
  if (name.includes(',')) return null
  const c = bareCity({ text: name.trim(), qualified: false, field: true })
  return c ? countryOfName(c.r) : null
}
// the distinct cities a text names where a place is written ("in Dubai or Lagos" names two; an older name of the same city is not a second one)
export const worldCitiesIn = (text: string): string[] => bareCitiesIn(text).map(c => c.text)
export function worldCityPlace(query: string): Place | null {
  const cities = bareCitiesIn(query)
  if (cities.length !== 1 || cities[0].qualified) return null   // two cities are never narrowed to the first one; "<City>, <Region>" is read by the qualified readers
  return placeOfBare(cities[0])
}
// A bare name that names no single place: two places share it about equally.
function ambiguousCity(text: string): string | null {
  for (const c of bareCitiesIn(text)) if (!c.qualified && !placeOfBare(c)) return c.text
  return null
}

// #1205: WHY the job-board source could not use a place, as a status suffix the progress row and the run report read ("skipped_no_place:<kind>:<text>"),
// never only "Not used for this search". <text> is the place as the user wrote it (letters, spaces and , . ' - only; at most 40 characters).
// Words for a part of the world larger than a country, and the general shape "<Name> Area" ("the Greater <City> Area", "the Bay Area"): a region, never a city.
const REGION_WORDS = /\b(europe|emea|apac|asia(?:[-\s]pacific)?|latam|latin america|africa|middle east|mena|north america|south america|nordics|dach|benelux|scandinavia|(?:(?:greater\s+)?[\p{L}'-]+(?:\s+[\p{L}'-]+)?|tri-state)\s+area)\b/iu
const clean = (t: string) => t.replace(/[^\p{L}\p{M} ,.'-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
export function placeSkipReason(query: string, where: readonly unknown[] = []): string {
  const places = where.filter((w): w is string => typeof w === 'string' && !!w.trim())
  if (places.length > 1 && !placeIn(query)) return `skipped_no_place:several:${clean(places.slice(0, 3).join(', '))}`
  for (const t of [query, ...places]) {
    const many = worldCitiesIn(t); if (many.length > 1) return `skipped_no_place:several:${clean(many.slice(0, 3).join(', '))}`
    const r = REGION_WORDS.exec(t); if (r) return `skipped_no_place:region:${clean(r[1])}`
    const a = ambiguousCity(t); if (a) return `skipped_no_place:ambiguous:${clean(a)}`
    const us = /\b(?:the\s+)?(?:US|USA|U\.S\.(?:A\.)?|United States(?: of America)?)\b/.exec(t); if (us) return `skipped_no_place:country:${clean(us[0].replace(/^the\s+/i, ''))}`
    // a country or a Canadian province written on its own (capitalised words: "Canada", "United Arab Emirates", "Ontario")
    const toks = t.match(/[\p{L}\p{M}.'-]+/gu) ?? []
    for (let i = 0; i < toks.length; i++) for (let n = Math.min(3, toks.length - i); n >= 1; n--) {
      const w = toks.slice(i, i + n); if (!w.every(x => /^\p{Lu}/u.test(x))) continue
      const text = w.join(' ')
      if (text.length > 2 && resolveSegment(text, true)) return `skipped_no_place:country:${clean(text)}`
      if (text.length > 2 && (regionOf(text) ?? '').startsWith('CA-')) return `skipped_no_place:province:${clean(text)}`
    }
    const city = /\b(?:in|near|around|based in)\s+((?:\p{Lu}[\p{L}'-]+)(?:\s+\p{Lu}[\p{L}'-]+){0,2})/u.exec(t); if (city) return `skipped_no_place:city:${clean(city[1])}`
    if (t !== query && /^\p{Lu}/u.test(t.trim())) return `skipped_no_place:city:${clean(t)}`
    // the text opens with a name and a qualifier this reader could not use ("<Name> (<XX>)", "<Name> / <Region>", "<Name> <XX>"): it names the place it could not read
    const head = /^\s*((?:\p{Lu}[\p{L}'-]+)(?:\s+\p{Lu}[\p{L}'-]*){0,2})\s*(?:[(|/]|$)/u.exec(t)
    if (head && (head[1].includes(' ') || !/^\s*\S+\s*$/.test(t))) return `skipped_no_place:city:${clean(head[1])}`
  }
  return 'skipped_no_place'
}
export function locationInState(state: string, ...locs: (string | undefined)[]): boolean {
  const abbr = Object.keys(STATES).find(k => STATES[k] === state)!
  return locs.some(l => !!l && (new RegExp(`\\b${state}\\b`, 'i').test(l) || new RegExp(`,\\s*${abbr}\\b`).test(l) || l.trim() === abbr))
}
// The quote is a sentence of the posting's own body text as the API returns it (never title + location joined: a
// real posting page shows those in separate elements). No usable body text means no evidence, nothing is invented.
// Up to 5 candidate quotes, one per body paragraph (first sentence of each), in page order.
export function bodyQuotes(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  // Greenhouse returns escaped HTML: unescape once, split into block elements so a quote never joins a heading to a
  // paragraph, then strip inline tags and decode what remains per block. Ashby plain text splits on line breaks.
  const out: string[] = []
  for (const block of unesc(raw).split(/<\/?(?:p|li|h[1-6]|br|div|ul|ol|tr|td|table|section)\b[^>]*>|\n+/i)) {
    const t = decodeText(block)
    if (t.length < 40) continue
    const first = t.match(/^(.{20,300}?[.!?])(\s|$)/)?.[1]
    const q = first ?? t.slice(0, 300).replace(/\s+\S*$/, '')
    if (q.length >= 20) out.push(q)
    if (out.length >= 5) break
  }
  return out
}
export const bodyQuote = (raw: unknown): string | null => bodyQuotes(raw)[0] ?? null
const onPage = (pageText: string, q: string) => norm(pageText).includes(norm(q))
// #533: the one posting-day rule, shared with the board record read (lib/sources/ats-posting.ts), so a posting has the same
// day whichever path found it. Strings only here (Lever's numeric createdAt is dated below).
const day = (v: unknown): string | null => typeof v === 'string' ? postingDay(v) : null
type Note = (code: string) => void
// `seen` reports how a BOARD LIST request went, for the per-board progress rows: 'answered' (200, or a plain 404 / 403 = no such board), 'failed' (no answer, 5xx / 429, cut, oversize, malformed).
type Seen = (r: 'answered' | 'failed') => void
const json = async (http: SafeGet, url: string, note?: Note, expect?: 'array' | 'jobs' | 'object', seen?: Seen): Promise<any> => {
  const r = await http(url, { accept: 'application/json' })
  if (!r) { note?.('unreachable'); seen?.('failed'); return null }
  if (r.status !== 200) { if (r.status >= 400 && !(r.status === 404 || r.status === 403 || r.status === 401 || r.status === 410)) note?.('http_error'); seen?.(r.status === 404 || r.status === 403 || r.status === 401 || r.status === 410 ? 'answered' : 'failed'); return null } // a missing or private board is normal, not a partial result
  if (r.truncated) { note?.('oversize'); seen?.('failed'); return null } // cut at the shared byte cap: never parse a prefix
  try {
    const parsed = JSON.parse(r.body)
    // A 200 that is not the documented shape (an empty object, no jobs array) is a parse failure, never a healthy empty board.
    if ((expect === 'array' && !Array.isArray(parsed)) || (expect === 'jobs' && !Array.isArray(parsed?.jobs)) || (expect === 'object' && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)))) { note?.('unparseable'); seen?.('failed'); return null }
    seen?.('answered')
    return parsed
  } catch { note?.('unparseable'); seen?.('failed'); return null }
}
function board(feed: string): { kind: 'gh' | 'ashby' | 'lever'; token: string } | null {
  let u: URL
  try { u = new URL(feed) } catch { return null }
  if (u.protocol !== 'https:' || u.search || u.hash || u.port || u.username || u.password) return null
  const parts = u.pathname.split('/').filter(Boolean)
  if (parts.length < 1 || !TOKEN.test(parts[0]) || /%/.test(u.pathname)) return null
  if (u.hostname === 'boards.greenhouse.io' || u.hostname === 'job-boards.greenhouse.io') return { kind: 'gh', token: parts[0] }
  if (u.hostname === 'jobs.ashbyhq.com') return { kind: 'ashby', token: parts[0] }
  if (u.hostname === 'jobs.lever.co') return { kind: 'lever', token: parts[0] }
  return null
}

// Which public ATS an evidence url belongs to (its documented hosts only), for the per-board progress rows.
export function atsKindOf(url: string): 'greenhouse' | 'lever' | 'ashby' | null {
  let h = ''; try { h = new URL(url).hostname.toLowerCase() } catch { return null }
  return h === 'boards.greenhouse.io' || h === 'job-boards.greenhouse.io' ? 'greenhouse' : h === 'jobs.lever.co' ? 'lever' : h === 'jobs.ashbyhq.com' ? 'ashby' : null
}
const cp = (n: number) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : ' ') // a malformed entity becomes a space, never an exception
const unesc = (t: string) => t.replace(/&#x([0-9a-f]+);/gi, (_, h) => cp(parseInt(h, 16))).replace(/&#(\d+);/g, (_, n) => cp(Number(n))).replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
const LINK = /https:\/\/(?:boards|job-boards)\.greenhouse\.io\/[A-Za-z0-9_-]+|https:\/\/jobs\.(?:ashbyhq\.com|lever\.co)\/[A-Za-z0-9_-]+/g
// Board links from the newest monthly Hacker News "Who is hiring" thread (public Algolia API: one story lookup, one comments page).
// Only comments that name the state contribute boards. A link in a comment is a lead for where to look, never evidence.
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
// Current month only: the title month and the creation time must both be the current UTC month. Older or future threads give nothing.
function currentThread(hits: unknown[]): string | null {
  const now = new Date()
  for (const h of hits as any[]) {
    const m = typeof h?.title === 'string' ? h.title.match(/^Ask HN: Who is hiring\? \(([A-Za-z]+) (\d{4})\)$/i) : null
    if (!m || !/^\d+$/.test(String(h.objectID)) || !Number.isFinite(h.created_at_i)) continue
    const c = new Date(h.created_at_i * 1000)
    if (MONTHS[now.getUTCMonth()] === m[1].toLowerCase() && now.getUTCFullYear() === Number(m[2]) && c.getUTCMonth() === now.getUTCMonth() && c.getUTCFullYear() === now.getUTCFullYear()) return String(h.objectID)
  }
  return null
}
// Board links from this month's Hacker News "Who is hiring" thread (public Algolia API, no key: one story lookup, two comment pages = 3 requests).
// Only top-level comments that name the state contribute boards. A link is where to look, never evidence: state, role and date are checked on the posting itself.
export async function hnBoards(http: SafeGet, state: string | ((text: string) => boolean), note?: Note): Promise<string[]> {
  const st = await json(http, 'https://hn.algolia.com/api/v1/search_by_date?tags=story,author_whoishiring&hitsPerPage=3', note)
  const id = currentThread(Array.isArray(st?.hits) ? st.hits : [])
  if (!id) return []
  const out: string[] = []
  for (const page of [0, 1]) {
    const cm = await json(http, `https://hn.algolia.com/api/v1/search?tags=comment,story_${id}&hitsPerPage=200&page=${page}`, note)
    for (const h of Array.isArray(cm?.hits) ? cm.hits : []) {
      if (typeof h?.comment_text !== 'string' || String(h.parent_id) !== id) continue
      const text = unesc(h.comment_text)
      if (!(typeof state === 'string' ? locationInState(state, text.replace(/<[^>]*>/g, ' ')) : state(text.replace(/<[^>]*>/g, ' ')))) continue
      out.push(...(text.match(LINK) ?? []))
    }
  }
  return [...new Set(out)]
}

// Board slugs to PROBE for a company this scan found: its domain's first label, then its bare name (and the hyphenated multiword form). A guess is where to look, never proof
// the board is that company's: a guessed board counts only for a posting that names the company in its title or quote.
export function guessSlugs(c: { name: string; domain?: string | null }): { token: string; byDomain: boolean }[] {
  const out = new Map<string, boolean>()
  const d = domainSlug(c.domain); if (d && TOKEN.test(d)) out.set(d, true)
  const words = c.name.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean)
  const bare = words.join(''), dashed = words.join('-')
  for (const t of [bare, dashed]) if (t.length >= 3 && TOKEN.test(t) && !out.has(t)) out.set(t, false)
  return [...out].map(([token, byDomain]) => ({ token, byDomain }))
}

export const jobBoardsAdapter: SourceAdapter = {
  id: 'jobboards',
  label: 'Greenhouse and Ashby public job boards',
  async collect({ query, keywords, feeds, pages, discovered, companies, http: rawHttp, page, note, tally, place: planned }) {
    const t0 = Date.now()
    let cut = false
    const http: SafeGet = async (url, o) => { if (Date.now() - t0 > jobBoardsLimits.budgetMs) { cut = true; return { status: 0, body: '' } } return rawHttp(url, o) }
    // With a page fetcher the quote must be a paragraph that is really on the posting page; none on the page means no evidence.
    // A page that cannot be fetched keeps the API paragraph for the verifier to decide, and is reported as partial.
    const quoteFor = async (url: string, body: unknown): Promise<string | null> => {
      const cands = bodyQuotes(body)
      if (!page || cands.length === 0) return cands[0] ?? null
      if (Date.now() - t0 > jobBoardsLimits.budgetMs) { cut = true; return cands[0] }
      // One page fetch can take far longer than its parts (3 redirects x 10 s, plus a render service), so it is cut here.
      let timer: ReturnType<typeof setTimeout> | undefined
      const text = await Promise.race([page(url).catch(() => null), new Promise<null>(res => { timer = setTimeout(() => res(null), jobBoardsLimits.pageMs) })])
      clearTimeout(timer)
      if (text === null) { note?.('page_unreachable'); return cands[0] }
      return cands.find(q => onPage(text, q)) ?? null
    }
    const place = planned !== undefined ? planned : placeIn(query)   // #1395: the runner's plan place when it read the request; never re-read from the words
    const state = place?.name ?? ''
    // The role terms are the planner's own role phrases (their head noun: "front desk receptionist" -> "receptionist", "sales staff" -> "sales").
    // The generic request keywords are only the fallback: they are the first six long words, which for "London UK B2B SaaS startups with
    // 10-50 employees ... hiring sales staff" never reach "sales".
    const heads = rolePhrases(query, [], place ? [place.name] : []).map(p => p.split(' ').pop()!).filter(w => w.length >= 3)
    const fromKeywords = keywords.filter(k => !GENERIC.has(k) && !(place && place.name.toLowerCase().split(' ').includes(k)))
    // A SALES ask matches the role by title on the sales role family (Account Executive, SDR, BDR, business development, revenue ... not only the word "sales"), and NOT on the request's other words:
    // "SaaS", "employees" and "startups" are words of the request, not roles, and admitted "Senior SaaS Engineer" as a sales posting while "Account Executive" was dropped (scan 8 trace).
    const salesAsk = heads.includes('sales')
    const roles = salesAsk ? ['sales'] : [...new Set([...fromKeywords, ...heads])] // other asks: the old keyword roles stay; the planner's role heads are added
    if (!place || roles.length === 0) return [] // never every place, never every role
    const windowDays = parseWindowDays(query) ?? WINDOW_DAYS // the user's own window when the request states one
    const fresh = (d: string | null) => !!d && Date.now() - Date.parse(d) <= windowDays * 86_400_000 && Date.parse(d) <= Date.now() + 86_400_000
    const out: Evidence[] = []
    const roleOk = (t: string) => salesAsk ? SALES_TITLE.test(t) : roles.some(k => t.toLowerCase().includes(k))
    // Boards come from the given feeds and from discovered page/hit URLs (posting links). Deduped; a lookalike host never yields a board.
    const seenBoards = new Set<string>()
    type Board = { kind: 'gh' | 'ashby' | 'lever'; token: string; company?: string; byDomain?: boolean }
    const boards: Board[] = []
    for (const u of [...feeds, ...(pages ?? []), ...(discovered ?? [])]) {
      const b = board(u)
      if (!b || seenBoards.has(`${b.kind}:${b.token}`)) continue
      seenBoards.add(`${b.kind}:${b.token}`)
      boards.push(b)
    }
    for (const u of await hnBoards(http, place.ok, note)) {
      const b = board(u)
      if (!b || seenBoards.has(`${b.kind}:${b.token}`)) continue
      seenBoards.add(`${b.kind}:${b.token}`)
      boards.push(b)
    }
    // Boards of the companies this scan found, by slug guess (public JSON, 3 keyless GETs per slug; a 404 is normal and not a partial result).
    const guessed: Board[] = []
    for (const c of (companies ?? []).slice(0, MAX_GUESS_COMPANIES)) for (const g of guessSlugs(c)) for (const kind of ['gh', 'ashby', 'lever'] as const) {
      if (seenBoards.has(`${kind}:${g.token}`)) continue
      seenBoards.add(`${kind}:${g.token}`)
      guessed.push({ kind, token: g.token, company: c.name, byDomain: g.byDomain })
    }
    // A guessed board's posting is kept only when the posting itself names the company: a slug (even the domain's first label) is where to look, not proof of ownership
    // (acme.dental shares "acme" with another company's board). Its title then leads with the company.
    const push = (b: Board, e: Evidence) => {
      if (!b.company) { out.push(e); return }
      if (norm(`${e.title} ${e.quote}`).includes(norm(b.company))) out.push({ ...e, title: `${b.company}: ${e.title}`.slice(0, 200) })
    }
    const kindName = { gh: 'greenhouse', lever: 'lever', ashby: 'ashby' } as const
    const seenFor = (b: Board): Seen => r => { if (!tally) return; const t = (tally[kindName[b.kind]] ??= { probed: 0, failed: 0, evidence: 0 }); t.probed++; if (r === 'failed') t.failed++ }
    for (const b of [...boards, ...guessed].slice(0, MAX_BOARDS)) {
      // one shared cap: explicit and discovered boards first, guessed ones fill what is left
      if (b.kind === 'lever') {
        // Lever's public postings JSON: createdAt (epoch milliseconds) is the only date and is used as the posting date.
        // A missing or non-numeric createdAt means no date and no evidence.
        const d = await json(http, `https://api.lever.co/v0/postings/${b.token}?mode=json`, note, 'array', seenFor(b))
        for (const j of Array.isArray(d) ? d : []) {
          const url = typeof j?.hostedUrl === 'string' ? j.hostedUrl : ''
          const loc = typeof j?.categories?.location === 'string' ? j.categories.location : undefined
          if (typeof j?.text !== 'string' || !url.startsWith('https://') || !roleOk(j.text) || !place.ok(loc, ...(Array.isArray(j?.categories?.allLocations) ? j.categories.allLocations.filter((x: unknown) => typeof x === 'string') : []))) continue
          const date = typeof j.createdAt === 'number' ? postingDay(j.createdAt) : null
          if (!fresh(date)) continue
          const quote = await quoteFor(url, j.descriptionPlain)
          if (!quote) continue
          push(b, { source: 'jobboards', url, title: `${j.text} (${loc ?? state})`.slice(0, 200), quote, date })
        }
      } else if (b.kind === 'ashby') {
        const d = await json(http, `https://api.ashbyhq.com/posting-api/job-board/${b.token}`, note, 'jobs', seenFor(b))
        for (const j of Array.isArray(d?.jobs) ? d.jobs : []) {
          if (j?.isListed !== true || typeof j.title !== 'string' || typeof j.jobUrl !== 'string' || !j.jobUrl.startsWith('https://')) continue
          if (!roleOk(j.title) || !place.ok(j.location, j.address?.postalAddress?.addressRegion)) continue
          const date = day(j.publishedAt)
          if (!fresh(date)) continue
          const quote = await quoteFor(j.jobUrl, j.descriptionPlain)
          if (!quote) continue
          push(b, { source: 'jobboards', url: j.jobUrl, title: `${j.title} (${j.location ?? state})`.slice(0, 200), quote, date })
        }
      } else {
        const d = await json(http, `https://boards-api.greenhouse.io/v1/boards/${b.token}/jobs`, note, 'jobs', seenFor(b))
        let n = 0
        for (const j of Array.isArray(d?.jobs) ? d.jobs : []) {
          if (n >= MAX_DETAIL) break
          if (!Number.isInteger(j?.id) || typeof j.title !== 'string' || !roleOk(j.title) || !place.ok(j.location?.name)) continue
          n++
          // The detail read is part of the board: a 5xx / timeout / malformed detail is a failed read (partial), never a healthy empty board.
          const det = await json(http, `https://boards-api.greenhouse.io/v1/boards/${b.token}/jobs/${j.id}`, note, 'object', seenFor(b))
          const date = day(det?.first_published)
          const url = typeof det?.absolute_url === 'string' ? det.absolute_url : ''
          if (!fresh(date) || !url.startsWith('https://')) continue
          const quote = await quoteFor(url, det.content)
          if (!quote) continue
          push(b, { source: 'jobboards', url, title: `${det.title} (${det.location?.name ?? state})`.slice(0, 200), quote, date, updated: day(det.updated_at) })
        }
      }
    }
    if (tally) for (const e of out.slice(0, 30)) { const k = atsKindOf(e.url); if (k) (tally[k] ??= { probed: 0, failed: 0, evidence: 0 }).evidence++ }
    if (cut) note?.('budget')
    return out.slice(0, 30)
  },
}
