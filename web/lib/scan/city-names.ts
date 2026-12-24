// The other names a city goes by, from GeoNames place data (city-names-data.ts, scripts/gen-city-names.mts): München for Munich,
// Torino for Turin, Cologne for Köln. A company's own page often writes its city in its own language, and that page names the
// requested city, not another place (#1435). Place data, never a list of cities in code.
// A name gives the others only when it identifies one city: on its own, or with the country (and state or province) the request
// gives. An ambiguous name gives none, which leaves the place check exactly as strict as it was without this data. The data
// compares names only among cities of 15,000 people or more: a smaller town may share an other name, so `region` comes with it.
import { CITY_NAMES } from './city-names-data.ts'

// Equal to place-agreement.ts plain(): the form page text is compared in. The generator folds with this function too.
export const foldPlaceName = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()

interface Row { country: string; region: string; names: { folded: string; written: string; alone: boolean; withCountry: boolean }[] }
let BY_NAME: Map<string, Row[]> | null = null
function byName(): Map<string, Row[]> {
  if (BY_NAME) return BY_NAME
  BY_NAME = new Map()
  for (const line of CITY_NAMES) {
    const [country, region, list] = line.split('|')
    const names = list.split(';').map(raw => {
      const mark = raw[0] === '~' || raw[0] === '-' ? raw[0] : '', written = mark ? raw.slice(1) : raw
      return { folded: foldPlaceName(written), written, alone: mark === '', withCountry: mark !== '-' }
    })
    const row: Row = { country, region: foldPlaceName(region), names }
    for (const n of names) BY_NAME.set(n.folded, [...(BY_NAME.get(n.folded) ?? []), row])
  }
  return BY_NAME
}

// `country` is an ISO 3166-1 alpha-2 code, `region` a first-level region's name (a US state, a Canadian province), both as the request gives them.
export interface CityScope { country?: string | null; region?: string | null }
// `region` is the city's first-level region from the place data, folded: the state a name stands for when the request gives none.
export interface CityNames { country: string; region: string; folded: string[]; written: string[] }
export function otherCityNames(city: string, scope: CityScope = {}): CityNames | null {
  const key = foldPlaceName(city)
  const region = scope.region ? foldPlaceName(scope.region) : null
  const fits = (byName().get(key) ?? []).filter(row => {
    const name = row.names.find(n => n.folded === key)!
    return (!scope.country || row.country === scope.country) && (!region || row.region === region) && (name.alone || (!!scope.country && name.withCountry))
  })
  if (fits.length !== 1) return null
  const others = fits[0].names.filter(n => n.folded !== key)
  return { country: fits[0].country, region: fits[0].region, folded: [...new Set(others.map(n => n.folded))], written: others.map(n => n.written) }
}
