import { US_CITY_RANKS, US_COUNTY_SHORT_NAMES } from './us-city-ranks.ts'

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
export const isUsCensusPlace = (city: string, abbr: string): boolean => (cityRanks().get(rankKey(city)) ?? []).some(r => r.abbr === abbr)
export function bareUsCity(name: string): { city: string; abbr: string } | null {
  const raw = name.trim()
  if (!/^[A-Z][\p{L}.'-]*(?:\s+[A-Z][\p{L}.'-]*){0,3}$/u.test(raw)) return null   // one place name, not a phrase or a list
  const key = rankKey(raw)
  if (COUNTY_SHORT_NAMES.has(key)) return null
  const l = cityRanks().get(key); if (!l?.length) return null
  // Names with comparable populations are ambiguous and cannot safely imply a state.
  if (l[1] && l[0].pop < 3 * l[1].pop) return null
  return { city: l[0].city, abbr: l[0].abbr }
}
