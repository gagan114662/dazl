// The main language of each country's own web, so a search for a place asks the free search engines for that country's
// pages in that language (ops/free_buyer_sources.py fetch_source). A table of facts about countries, not a rule about any
// search. A country not in it is searched as before: in English, with no country. Kraków, 2026-12-15: asked in English with
// no country, the engines returned only US plumbers.
const MAIN_LANGUAGE: Record<string, string> = {
  US: 'en', GB: 'en', CA: 'en', AU: 'en', NZ: 'en', IE: 'en', ZA: 'en', IN: 'en', SG: 'en', PH: 'en', NG: 'en', KE: 'en', GH: 'en',
  PL: 'pl', PT: 'pt', BR: 'pt', ES: 'es', MX: 'es', AR: 'es', CL: 'es', CO: 'es', PE: 'es', UY: 'es',
  FR: 'fr', BE: 'nl', NL: 'nl', DE: 'de', AT: 'de', CH: 'de', LU: 'fr', IT: 'it',
  SE: 'sv', NO: 'nb', DK: 'da', FI: 'fi', IS: 'is',
  CZ: 'cs', SK: 'sk', HU: 'hu', RO: 'ro', BG: 'bg', GR: 'el', TR: 'tr', UA: 'uk', HR: 'hr', SI: 'sl', RS: 'sr',
  LT: 'lt', LV: 'lv', EE: 'et',
  JP: 'ja', KR: 'ko', CN: 'zh', TW: 'zh', HK: 'zh', TH: 'th', VN: 'vi', ID: 'id', MY: 'ms',
  IL: 'he', AE: 'ar', SA: 'ar', EG: 'ar', MA: 'ar', QA: 'ar',
}

/** The locale the search engines are asked in for a country, as `pl-PL`; null when the country is unknown or not listed. */
export function searchLocale(country: string | null | undefined): string | null {
  const code = typeof country === 'string' ? country.trim().toUpperCase() : ''
  const language = /^[A-Z]{2}$/.test(code) ? MAIN_LANGUAGE[code] : undefined
  return language ? `${language}-${code}` : null
}

/** The English name of a country's main language when it is not English ("Polish"): searches are also written in it. */
export function localLanguageName(country: string | null | undefined): string | null {
  const locale = searchLocale(country)
  if (!locale || locale.startsWith('en-')) return null
  try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(locale.split('-')[0]) ?? null } catch { return null }
}
