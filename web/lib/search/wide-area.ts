// A search typed for several countries, or for a whole continent ("United States, United Kingdom, Canada and Europe"), is one
// area made of all of them. The single-place rule (an organisation outside the city or country typed is outside the area) read
// such a search as one place and ruled out companies inside it (Pancake benchmark, 2026-12-14: a US company was refused for a
// US, UK, Canada and Europe search). Here a wide area keeps an organisation unless the place it is in names a country the area
// leaves out; a town with no country stated is not a reason to refuse it.
import { countriesIn } from '../scan/countries.ts'

// ISO alpha-2 codes of the countries of Europe (the continent, not only the European Union).
const EUROPE = new Set('AD AL AT BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS SE SI SK SM UA VA XK AX'.split(' '))
const CONTINENTS: [RegExp, Set<string> | 'all'][] = [
  [/\b(?:europe|european union|eu|eea|emea)\b/i, EUROPE],
  [/\b(?:worldwide|global(?:ly)?|anywhere|international(?:ly)?|online)\b/i, 'all'],
]

interface Area { countries: Set<string>; all: boolean; wide: boolean }

export function areaOf(location: string): Area {
  const text = (location || '').replace(/\s+(?:and|&|or)\s+/gi, ', ').replace(/[;/]/g, ',')
  const named = countriesIn(text)
  const countries = new Set(named)
  let all = false, continent = false
  for (const [re, set] of CONTINENTS) if (re.test(text)) { continent = true; if (set === 'all') all = true; else for (const c of set) countries.add(c) }
  return { countries, all, wide: continent || named.length >= 2 }
}

// null: the place typed is one place, so the usual single-place rule decides. true: inside the wide area, or no country is
// stated for where the organisation is (not known to be outside). false: it names a country the wide area leaves out.
export function inWideArea(locatedIn: unknown, location: string): boolean | null {
  const area = areaOf(location)
  if (!area.wide) return null
  if (area.all) return true
  const where = typeof locatedIn === 'string' ? countriesIn(locatedIn) : []
  if (!where.length) return true
  return where.some(c => area.countries.has(c))
}

export const WIDE_AREA_PROMPT = 'When the SELLER location lists several countries or regions, or names a continent (for example "United States, United Kingdom, Canada and Europe"), it is ONE area made of all of them: an organisation in any of them is inside, a continent includes every country in it, and area is in_named_place.'

// The place a search query names. A wide area written as one string ("United States, United Kingdom, Canada and Europe") makes
// a poor web search, so each query names one of its places in turn; a single place is used as typed.
export function searchPlace(location: string, i: number): string {
  if (!areaOf(location).wide) return location
  const places = (location || '').replace(/\s+(?:and|&|or)\s+/gi, ', ').replace(/[;/]/g, ',').split(',').map(p => p.trim()).filter(Boolean)
  return places.length ? places[i % places.length] : location
}
