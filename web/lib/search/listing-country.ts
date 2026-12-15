// The country of a listing page, from the site that carries it. A national trade directory, review site or company register
// lists businesses of one country, so a company whose evidence is its profile there is a business of that country. Kraków
// search, 2026-12-15: plumbers listed on US and UK directories (HomeAdvisor, Angi, The Blue Book, Checkatrade, the UK company
// register) were proposed as buyers and each took a research slot before being ruled out as outside the area.
// Only sites whose listings cover one country are named here. A global site (Yelp, LinkedIn, Google, Houzz, Bark) and a plain
// country ending on a company's own website say nothing (see connectors/country-domain-hints.ts).
const ONE_COUNTRY_SITES: Readonly<Record<string, string>> = {
  'homeadvisor.com': 'US', 'angi.com': 'US', 'angieslist.com': 'US', 'thumbtack.com': 'US', 'buildzoom.com': 'US',
  'thebluebook.com': 'US', 'bestprosintown.com': 'US', 'yellowpages.com': 'US', 'superpages.com': 'US', 'manta.com': 'US',
  'porch.com': 'US', 'chamberofcommerce.com': 'US',
  'checkatrade.com': 'GB', 'yell.com': 'GB', 'mybuilder.com': 'GB', 'ratedpeople.com': 'GB', 'trustatrader.com': 'GB',
  'which.co.uk': 'GB', 'companiesintheuk.co.uk': 'GB', 'endole.co.uk': 'GB',
  'homestars.com': 'CA', 'yellowpages.ca': 'CA', 'canada411.ca': 'CA', '411.ca': 'CA',
  'hipages.com.au': 'AU', 'truelocal.com.au': 'AU', 'yellowpages.com.au': 'AU', 'oneflare.com.au': 'AU',
  'panoramafirm.pl': 'PL', 'pkt.pl': 'PL', 'oferteo.pl': 'PL', 'aleo.com': 'PL',
}
// Sites that list several countries under a country part of the address (bbb.org/us/il/…, bbb.org/ca/ns/…).
const COUNTRY_IN_PATH: Readonly<Record<string, RegExp>> = { 'bbb.org': /^\/(us|ca)\//i }
// A government's own site: its registers and licence lists are that country's.
const GOVERNMENT: readonly [RegExp, string][] = [
  [/\.(?:gov|mil)$/, 'US'], [/\.gov\.uk$/, 'GB'], [/\.gc\.ca$/, 'CA'], [/\.gov\.au$/, 'AU'], [/\.govt\.nz$/, 'NZ'],
  [/\.gov\.pl$/, 'PL'], [/\.gov\.pt$/, 'PT'], [/\.gouv\.fr$/, 'FR'], [/\.gov\.ie$/, 'IE'], [/\.gov\.in$/, 'IN'],
  [/\.gov\.za$/, 'ZA'], [/\.gob\.es$/, 'ES'], [/\.gob\.mx$/, 'MX'], [/\.gov\.br$/, 'BR'],
]

const on = (host: string, site: string) => host === site || host.endsWith('.' + site)

/** ISO alpha-2 country of the listing at `url`, or null when the site does not tie its listings to one country. */
export function listingCountry(url: string): string | null {
  let parsed: URL
  try { parsed = new URL(url) } catch { return null }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '')
  for (const [site, code] of Object.entries(ONE_COUNTRY_SITES)) if (on(host, site)) return code
  for (const [site, path] of Object.entries(COUNTRY_IN_PATH)) {
    if (!on(host, site)) continue
    const m = parsed.pathname.match(path)
    return m ? m[1].toUpperCase() : null
  }
  for (const [ending, code] of GOVERNMENT) if (ending.test(host)) return code
  return null
}
