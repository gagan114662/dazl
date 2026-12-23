import { audienceParts, conjunction, countryName, marketCountry } from './search-audience.ts'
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
  for (const part of query.split(',')) {
    const code = marketCountry(part)
    if (code && !countries.includes(code)) countries.push(code)
  }
  if (countries.length > 1) return countries
  if (place?.country && !resolveSegment(place.name, true)) return [place.country]
  const regions = place ? regionsIn(place.name).map(countryOfRegion) : []
  return countries.length ? countries : regions
}

function readMarkets(brief: string) {
  const { query, omitted } = audienceParts(brief)
  const exclusions = omitted.flatMap(part => part.split(/[;,]/).flatMap(segment => segment.split(conjunction)))
  const excluded = new Set(exclusions.flatMap(place => {
    const code = marketCountry(place)
    return code ? [code] : countriesIn(place.trim())
  }))
  // Keep comma-qualified cities together. A conjunction only separates places if both sides resolve.
  const coordinated = query.split(conjunction).map((part, i) => countriesForPlace(i ? `near ${part}` : part))
  const namedPlaces = coordinated.filter(countries => countries.length > 0)
  const queryCountries = [...new Set(namedPlaces.length > 1 ? namedPlaces.flat() : countriesForPlace(query))]
  // A country mentioned in an excluded buyer type cannot set a default.
  // It conflicts with a stated destination only when the country itself was excluded.
  const excludedCountries = new Set(exclusions.map(place =>
    countryName(place.trim().replace(/^(?:in|au|aux|en)\s+/iu, ''))).filter((code): code is string => !!code))
  return { query, excluded, queryCountries, excludedCountries }
}

export const MAX_SEARCH_MARKETS = 4
export function searchMarketTasks(brief: string): { country: string; original: string }[] | null {
  const { queryCountries, excludedCountries } = readMarkets(brief)
  const markets = queryCountries.filter(country => !excludedCountries.has(country))
  if (markets.length > MAX_SEARCH_MARKETS) return null
  return markets.map(country => ({ country, original: brief }))
}

export function marketSearchAllocations(brief: string, searchLimit: number): { country: string; original: string; maxSearches: number }[] | null {
  const tasks = searchMarketTasks(brief)
  if (!tasks || !Number.isSafeInteger(searchLimit) || searchLimit < tasks.length) return null
  if (!tasks.length) return []
  const each = Math.floor(searchLimit / tasks.length)
  const remainder = searchLimit % tasks.length
  return tasks.map((task, index) => ({ ...task, maxSearches: each + (index < remainder ? 1 : 0) }))
}

export function marketTaskInstructions(brief: string): string | null {
  const tasks = searchMarketTasks(brief)
  if (!tasks || tasks.length < 2) return null
  return `This request names separate search markets. Work on each market separately within the shared search allowance. For each task, keep the original request beside any translation and search in the local language as well as the request's language. Apply every other requirement and exclusion in the original request. Tasks: ${JSON.stringify(tasks)}`
}

export function resolveSearchMarket(brief: string, profile?: Partial<SearchMarket> | null, account?: Partial<SearchMarket> | null): SearchMarket {
  const { query, excluded, queryCountries, excludedCountries } = readMarkets(brief)
  if (!query && excluded.size) return { country: null, language: null }
  if (queryCountries.length > 1 || (queryCountries.length === 1 && excludedCountries.has(queryCountries[0]))) return { country: null, language: null }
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
