// What this process knows about places, readable synchronously. It holds NO place of its own: every entry was put there by the place
// resolver (lib/geo/resolve-place.ts, a free OpenStreetMap lookup) for a place somebody actually asked about, so a town of 3,000 people
// and a capital city are handled by exactly the same code. No city, region or country is named in this file.
// Pure (no node:, no network): the page bundle may import it; there the registry is simply empty.

// city: a city, town or village; district: a part of one; area: a county or district around towns; region: a state or province
export type PlaceKind = 'city' | 'district' | 'area' | 'region' | 'country' | 'other'
export interface ResolvedPlace {
  name: string                 // the place itself as the map names it ("Dubai Marina", "Oakville", "Ontario")
  city: string | null          // the city it is, or lies in (null for a region or a country)
  region: string | null        // state / province / nation ("Ontario", "England", "Maharashtra")
  region_code: string | null   // ISO 3166-2 when the map gives one ("CA-ON", "GB-ENG")
  country: string | null
  country_code: string | null  // ISO 3166-1 alpha-2, upper case
  lat: number
  lon: number
  bbox: [number, number, number, number] | null   // south, north, west, east
  display: string
  importance: number           // the map's own 0..1 prominence of the place (a capital city near 0.9, a hamlet near 0.2); 0 when not given
  population: number | null    // residents, when the map records them
  kind: PlaceKind
  aliases: string[]            // other names the map records for the same place (an older or a local spelling), folded
  within?: string[]            // the names of the levels the map lists above the place and below its region (its district, city, county), folded; absent on an answer saved before these were kept
  alsoRegion?: boolean         // the map lists the same spot, with the same extent, as a state or province too: a city that is its own region
}
// `place` is the best reading of the text; `candidates` are the OTHER places the map offered for the same text. When some of them carry
// the same name in another region or country (`namesakes`), the name alone does not say which place is meant.
export interface PlaceResolution { query: string; place: ResolvedPlace; candidates: ResolvedPlace[] }

export const foldPlace = (s: string): string => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

const MAX_ENTRIES = 2_000
const byQuery = new Map<string, PlaceResolution>()   // the text exactly as it was asked
const byName = new Map<string, PlaceResolution>()    // a bare place name or alias -> the resolution of that bare name

function put(map: Map<string, PlaceResolution>, key: string, r: PlaceResolution): void {
  map.delete(key); map.set(key, r)
  if (map.size > MAX_ENTRIES) map.delete(map.keys().next().value!)
}
export function rememberPlace(r: PlaceResolution): void {
  const q = foldPlace(r.query)
  if (!q) return
  put(byQuery, q, r)
  for (const n of namesOf(r.place)) if (n === q || !byName.has(n)) put(byName, n, r)
}
// Server processes hand in a loader for the answers saved by earlier runs and by other workers (lib/geo/resolve-place.ts). It is called
// when a name is not known here; the loader itself decides whether there is anything new to read (it is cheap when there is not).
let loader: (() => void) | null = null
export function setSavedPlaceLoader(fn: (() => void) | null): void { loader = fn }
// The resolution of this text, when the resolver has already answered it in this process (or its saved answers were loaded). Never a lookup.
export function knownPlace(text: string): PlaceResolution | null {
  const k = foldPlace(text)
  if (!k) return null
  const hit = byQuery.get(k) ?? byName.get(k)
  if (hit || !loader) return hit ?? null
  try { loader() } catch { /* a cache that cannot be read is only empty */ }
  return byQuery.get(k) ?? byName.get(k) ?? null
}
export const knownPlaceCount = (): number => byQuery.size
// test-only
export const forgetPlaces = (): void => { byQuery.clear(); byName.clear() }

export const namesOf = (p: ResolvedPlace): string[] => [...new Set([foldPlace(p.name), ...p.aliases.map(foldPlace)].filter(Boolean))]
export const sameName = (a: ResolvedPlace, b: ResolvedPlace): boolean => { const n = new Set(namesOf(a)); return namesOf(b).some(x => n.has(x)) }
const sameSpot = (a: ResolvedPlace, b: ResolvedPlace): boolean =>
  (!!a.country_code && a.country_code === b.country_code) && (a.region_code && b.region_code ? a.region_code === b.region_code : foldPlace(a.region ?? '') === foldPlace(b.region ?? ''))
// A place below the level of a country or a state: what a request means by "a city".
export const isLocality = (p: ResolvedPlace): boolean => p.kind === 'city' || p.kind === 'district' || p.kind === 'area'
const level = (p: ResolvedPlace): string => (isLocality(p) ? 'locality' : p.kind)
// The other places of the SAME LEVEL that carry the resolved place's name in a different region or country. A state or country that
// shares a city's name is another level, not a namesake; a county counts only by its own name, never by a short form of it.
export const namesakes = (r: PlaceResolution): ResolvedPlace[] => {
  const names = new Set(namesOf(r.place))
  return r.candidates.filter(c => level(c) === level(r.place) && !sameSpot(c, r.place) && (names.has(foldPlace(c.name)) || (c.kind !== 'area' && sameName(c, r.place))))
}
// A bare name is AMBIGUOUS when a namesake is about as big as the best reading; it is not when one place plainly dominates the name.
// When the map records the residents of both, residents decide (the best reading has several times the namesake's); otherwise the map's own
// prominence does (well above the namesake's). Two numbers, the same for every name on earth.
export const DOMINANCE_RESIDENTS = 3
export const DOMINANCE_MARGIN = 0.15
const rivals = (r: PlaceResolution, c: ResolvedPlace): boolean => r.place.population !== null && c.population !== null
  ? r.place.population < DOMINANCE_RESIDENTS * c.population
  : r.place.importance - c.importance < DOMINANCE_MARGIN
export const isAmbiguous = (r: PlaceResolution): boolean => namesakes(r).some(c => rivals(r, c))
// The country a bare name stands for: the best reading's, unless a namesake in ANOTHER country is about as prominent (then: null, the
// name needs its country written). Namesakes inside the same country do not make the country uncertain.
export const countryOfName = (r: PlaceResolution): string | null =>
  r.place.country_code && !namesakes(r).some(c => c.country_code !== r.place.country_code && rivals(r, c)) ? r.place.country_code : null

// ---- the ONE rule for a shared name ----
// A place written somewhere else (a page, a contact record, a job posting) with the SAME NAME as the requested place is the requested
// place only when its own region / country agrees with the request's. "Same name, different region" is a mismatch for every name alike;
// no name is special. A mention that states no region and no country is `unknown`: the caller decides what an unqualified name is worth.
export interface StatedPlace { name: string; region?: string | null; region_code?: string | null; country_code?: string | null }
export type SameNameVerdict = 'same' | 'different_region' | 'different_name' | 'unknown'
export function sameNameRule(asked: ResolvedPlace, stated: StatedPlace): SameNameVerdict {
  if (!namesOf(asked).includes(foldPlace(stated.name))) return 'different_name'
  const cc = stated.country_code?.toUpperCase() ?? null
  if (cc && asked.country_code && cc !== asked.country_code) return 'different_region'
  const code = stated.region_code?.toUpperCase() ?? null
  let region = foldPlace(stated.region ?? '')
  // The written "region" may be the place's own name again or its country spelled a way the tables do not carry: neither is a region statement.
  if (region && !code && (namesOf(asked).includes(region) || region === foldPlace(asked.country ?? ''))) region = ''
  // A region the request's place does not have at all (a country, a city-state) cannot be contradicted by one.
  if ((code || region) && (asked.region || asked.region_code)) {
    const sameCode = !!code && !!asked.region_code && code === asked.region_code
    const shortCode = !!region && !!asked.region_code && region.toUpperCase() === asked.region_code.split('-')[1]
    const sameRegion = !!region && region === foldPlace(asked.region ?? '')
    return sameCode || shortCode || sameRegion ? 'same' : 'different_region'
  }
  return cc && asked.country_code ? 'same' : 'unknown'
}
