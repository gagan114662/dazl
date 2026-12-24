import { audienceParts, conjunction, countryName, marketCountry } from './search-audience.ts'
import { marketLanguage, profileMarket } from '../discover/profile-market.ts'
import { placeIn } from '../sources/jobboards.ts'
import { countriesIn, countryOfRegion, regionsIn, resolveSegment } from './countries.ts'
import { isoCountry } from './icp.ts'
import { regionName } from './stored-placeholders.ts'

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

// The city a part of the request names inside its one country ("Lisbon" in "Hotels in Lisbon, Portugal"), so a search naming only
// that city counts toward that country's market (lib/search/market-sources.ts). A name that is a country, or that the country's
// own name holds ("South" read from "South Korea"), is no city.
function cityOf(part: string, countries: readonly string[]): string | null {
  if (countries.length !== 1) return null
  const place = placeIn(part), name = place?.name.split(',')[0]?.trim()
  if (!place || !name || (place.country && place.country !== countries[0]) || countryName(name)) return null
  return (regionName(countries[0]) ?? '').toLowerCase().includes(name.toLowerCase()) ? null : name
}

function readMarkets(brief: string) {
  const { query, omitted } = audienceParts(brief)
  const exclusions = omitted.flatMap(part => part.split(/[;,]/).flatMap(segment => segment.split(conjunction)))
  const excluded = new Set(exclusions.flatMap(place => {
    const code = marketCountry(place)
    return code ? [code] : countriesIn(place.trim())
  }))
  // Keep comma-qualified cities together. A conjunction only separates places if both sides resolve.
  const parts = query.split(conjunction).map((part, i) => i ? `near ${part}` : part)
  const coordinated = parts.map(countriesForPlace)
  const namedPlaces = coordinated.filter(countries => countries.length > 0)
  const queryCountries = [...new Set(namedPlaces.length > 1 ? namedPlaces.flat() : countriesForPlace(query))]
  const cities = new Map<string, string[]>()
  if (namedPlaces.length > 1) parts.forEach((part, i) => {
    const city = cityOf(part, coordinated[i])
    if (city) cities.set(coordinated[i][0], [...new Set([...(cities.get(coordinated[i][0]) ?? []), city])])
  })
  // A country mentioned in an excluded buyer type cannot set a default.
  // It conflicts with a stated destination only when the country itself was excluded.
  const excludedCountries = new Set(exclusions.map(place =>
    countryName(place.trim().replace(/^(?:in|au|aux|en)\s+/iu, ''))).filter((code): code is string => !!code))
  return { query, excluded, queryCountries, excludedCountries, cities }
}

export const MAX_SEARCH_MARKETS = 4
// places: the cities the request names in that country, if any ("Lisbon" for Portugal in "Hotels in Lisbon, Portugal and Madrid, Spain").
export function searchMarketTasks(brief: string): { country: string; original: string; places: string[] }[] | null {
  const { queryCountries, excludedCountries, cities } = readMarkets(brief)
  const markets = queryCountries.filter(country => !excludedCountries.has(country))
  if (markets.length > MAX_SEARCH_MARKETS) return null
  return markets.map(country => ({ country, original: brief, places: cities.get(country) ?? [] }))
}

export function resolveSearchMarket(brief: string, profile?: Partial<SearchMarket> | null, account?: Partial<SearchMarket> | null): SearchMarket {
  const { query, excluded, queryCountries, excludedCountries } = readMarkets(brief)
  if (!query && excluded.size) return { country: null, language: null }
  // The markets left once the request's own exclusions are out, as searchMarketTasks reads them: "France and Germany excluding
  // France" is a search of Germany, in Germany's locale.
  const included = queryCountries.filter(country => !excludedCountries.has(country))
  if (included.length > 1 || (queryCountries.length && !included.length)) return { country: null, language: null }
  const savedProfile = profileMarket(profile)
  const profileCountry = savedProfile.country && !excluded.has(savedProfile.country) ? savedProfile.country : null
  const savedAccount = isoCountry(account?.country)
  const accountCountry = savedAccount && !excluded.has(savedAccount) ? savedAccount : null
  const country = included.length === 1 ? included[0] : profileCountry ?? accountCountry
  const profileLanguage = !savedProfile.country || savedProfile.country === country ? savedProfile.language : null
  const accountLanguage = !savedAccount || savedAccount === country ? marketLanguage(account?.language) : null
  return { country, language: profileLanguage ?? accountLanguage }
}

// TinyFish derives a country from language alone. Send neither hint when there is no country.
export function tinyfishMarket(market: SearchMarket): { location?: string; language?: string } {
  return market.country ? { location: market.country, ...(market.language ? { language: market.language } : {}) } : {}
}
