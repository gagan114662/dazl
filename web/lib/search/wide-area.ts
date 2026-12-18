// A search typed for several countries, or for a whole continent ("United States, United Kingdom, Canada and Europe"), is one
// area made of all of them. The single-place rule (an organisation outside the city or country typed is outside the area) read
// such a search as one place and ruled out companies inside it (Pancake benchmark, 2026-12-14: a US company was refused for a
// US, UK, Canada and Europe search). Here a wide area keeps an organisation unless the place it is in names a country the area
// leaves out; a town with no country stated is not a reason to refuse it.
import { audienceParts, conjunction, countryName } from '../scan/search-audience.ts'
import { countriesIn, countryOfRegion, regionsIn } from '../scan/countries.ts'

// ISO alpha-2 codes of the countries of Europe (the continent, not only the European Union).
const EUROPE = new Set('AD AL AT BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS SE SI SK SM UA VA XK AX'.split(' '))
const CONTINENTS: [RegExp, Set<string> | 'all'][] = [
  [/\b(?:europe|european union|eu|eea|emea)\b/i, EUROPE],
  [/\b(?:worldwide|global(?:ly)?|anywhere|international(?:ly)?|online)\b/i, 'all'],
]

interface Area { countries: Set<string>; all: boolean; wide: boolean }

function splitPlaces(text: string) {
  return text.split(/[;,/]|\s+&\s+/u).flatMap(part =>
    countryName(part) ? [part] : part.split(conjunction)
  ).map(p => p.trim()).filter(Boolean)
}

// A country must itself be excluded. "Distributors in X" excludes a kind of
// buyer, not every company located in X. Keep the full brief for the planner.
function excludedCountries(omitted: string[]) {
  const codes = new Set<string>()
  for (const value of omitted.flatMap(part => part.split(/[;,]/u))) {
    for (const place of splitPlaces(value)) {
      const name = place.replace(/^:?\s*(?:(?:based in|located in|in|en|au|aux|near)\s+)?/iu, '')
      const code = countryName(name) ?? countryName(name.replace(/^(?:(?:la|le|les|die|der|das|el|los|las)\s+|l['’])/iu, ''))
      // "Distributors in X and Y" never promotes Y to a separate exclusion.
      if (!code) break
      codes.add(code)
    }
  }
  return codes
}

function scope(location: string, brief?: string) {
  const { query, omitted } = audienceParts(location || '')
  const excluded = excludedCountries(brief ? omitted.concat(audienceParts(brief).omitted) : omitted)
  const places = splitPlaces(query)
  const text = places.join(', ')
  const countries = new Set(countriesIn(text))
  for (const place of places) {
    const code = countryName(place)
    if (code) countries.add(code)
  }
  const multi = countries.size >= 2
  let all = false, continent = false
  for (const [re, set] of CONTINENTS) if (re.test(text)) { continent = true; if (set === 'all') all = true; else for (const c of set) countries.add(c) }
  for (const code of excluded) countries.delete(code)
  const targets = places.filter(p => !excluded.has(countryName(p) ?? ''))
  return { countries, all, wide: continent || multi, excluded, query, places: targets }
}

export function areaOf(location: string): Area {
  const { countries, all, wide } = scope(location)
  return { countries, all, wide }
}

// Translated names steer retrieval. Only the address parser can identify a
// stated country on a record. A town alone does not prove it is out of area.
export function inWideArea(locatedIn: unknown, location: string, brief?: string): boolean | null {
  const area = scope(location, brief)
  const where = typeof locatedIn === 'string' ? countriesIn(locatedIn) : []
  if (!where.length && typeof locatedIn === 'string') where.push(...regionsIn(locatedIn).map(countryOfRegion))
  if (where.length && where.every(c => area.excluded.has(c))) return false
  if (!area.wide) return null
  return !where.length || area.all || where.some(c => area.countries.has(c))
}

export const WIDE_AREA_PROMPT = 'When the SELLER location lists several countries or regions, or names a continent (for example "United States, United Kingdom, Canada and Europe"), it is ONE area made of all of them: an organisation in any of them is inside, respect explicit exclusions in the brief even within a continent or worldwide. Return area in_named_place only for included locations.'

// The place a search query names. A wide area written as one string ("United States, United Kingdom, Canada and Europe") makes
// a poor web search, so each query names one of its places in turn; a single place is used as typed.
export function searchPlaces(location: string, brief?: string) {
  return scope(location, brief).places
}

export function searchPlace(location: string, i: number): string {
  const area = scope(location)
  if (!area.wide) return area.query
  const places = area.places
  return places.length ? places[i % places.length] : ''
}
