import { positiveBrief, SKIP_LABEL } from './brief-parts.ts'
import { marketLanguage, profileMarket } from '../discover/profile-market.ts'
import { placeIn } from '../sources/jobboards.ts'
import { countriesIn, countryOfRegion, regionsIn, resolveSegment } from './countries.ts'
import { isoCountry } from './icp.ts'

export interface SearchMarket {
  country: string | null
  language: string | null
}

export const MARKET_NOTICE = 'Searched without a market, so results lean US/English. Set your country in Settings.'

export { marketLanguage }

export function browserMarket(locale: unknown): SearchMarket {
  if (typeof locale === 'string' && locale.length <= 80) {
    try {
      const parsed = new Intl.Locale(locale)
      return { country: isoCountry(parsed.region), language: marketLanguage(parsed.language) }
    } catch { /* browser provided no usable locale */ }
  }
  return { country: null, language: null }
}

function countriesForPlace(query: string): string[] {
  const place = placeIn(query)
  const countries = countriesIn(query)
  if (countries.length > 1) return countries
  if (place?.country && !resolveSegment(place.name, true)) return [place.country]
  const regions = place ? regionsIn(place.name).map(countryOfRegion) : []
  return countries.length ? countries : regions
}

// Use the same list boundaries for both the reviewed and edited audience.
const conjunction = /\s+(?:and|or|et|ou|y|o|und|oder)\s+/iu
const exclusionWord = /(?:^|[\s,;])(?:excluding|exclude|except(?:\s+for)?|sauf|hors|excepto|salvo|außer|ausser|ohne|but\s+not(?!\s+only)|mais\s+pas(?!\s+seulement)|pero\s+no(?!\s+solo)|aber\s+nicht(?!\s+nur)|pas\s+(?:en|au|aux|à)|no\s+en|nicht\s+in|not(?=\s+(?:(?:based|located)\s+)?(?:in|near|around)\s)|(?<=,\s?)not(?!\s+only))(?=\s|:)/iu

function firstExclusion(audience: string) {
  const explicit = exclusionWord.exec(audience)
  // "Outside sales reps in …" describes the role. Only split before an actual country.
  const outside = /(?:^|[\s,;])outside(?:\s+of)?\s+/iu.exec(audience)
  if (!outside || (explicit && explicit.index < outside.index)) return explicit
  const place = audience.slice(outside.index + outside[0].length).split(/[;,]/, 1)[0].split(conjunction, 1)[0]
  return resolveSegment(place, true) ? outside : explicit
}

export function resolveSearchMarket(brief: string, profile?: Partial<SearchMarket> | null, account?: Partial<SearchMarket> | null): SearchMarket {
  // Keep the full brief for the planner. Only explicit positive places can steer provider location.
  const audience = positiveBrief(brief)
  const omitted = brief.split('. ' + SKIP_LABEL).slice(1)
  const exclusion = firstExclusion(audience)
  const query = exclusion ? audience.slice(0, exclusion.index).trim() : audience
  if (exclusion) omitted.push(audience.slice(exclusion.index + exclusion[0].length))
  const excluded = new Set(omitted.flatMap(part => part.split(/[;,]/).flatMap(segment =>
    segment.split(conjunction).flatMap(place => countriesIn(place.trim())))))
  if (exclusion && !query && excluded.size) return { country: null, language: null }
  // Keep comma-qualified cities together. A conjunction only separates places if both sides resolve.
  const coordinated = query.split(conjunction).map((part, i) => countriesForPlace(i ? `near ${part}` : part))
  const namedPlaces = coordinated.filter(countries => countries.length > 0)
  const queryCountries = [...new Set(namedPlaces.length > 1 ? namedPlaces.flat() : countriesForPlace(query))]
  if (queryCountries.length > 1) return { country: null, language: null }
  const savedProfile = profileMarket(profile)
  const profileCountry = savedProfile.country && !excluded.has(savedProfile.country) ? savedProfile.country : null
  const savedAccount = isoCountry(account?.country)
  const accountCountry = savedAccount && !excluded.has(savedAccount) ? savedAccount : null
  const country = queryCountries.length === 1 ? queryCountries[0] : profileCountry ?? accountCountry
  const profileLanguage = !savedProfile.country || savedProfile.country === country ? savedProfile.language : null
  const accountLanguage = !savedAccount || savedAccount === country ? marketLanguage(account?.language) : null
  return { country, language: profileLanguage ?? accountLanguage }
}

// TinyFish derives a country from language alone. Send neither hint when there is no country.
export function tinyfishMarket(market: SearchMarket): { location?: string; language?: string } {
  return market.country ? { location: market.country, ...(market.language ? { language: market.language } : {}) } : {}
}
