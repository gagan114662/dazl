import { addressGeography, streetKeys } from '../scan/contact-agreement.ts'
import { countryOfRegion, regionOf, resolveSegment } from '../scan/countries.ts'
import { placeAgreement } from '../scan/place-agreement.ts'

type CountryScope = 'US' | 'CA'

export function countryStreetScope(where: readonly string[]): CountryScope | null {
  const scopes = where.filter(w => w.trim())
  if (scopes.some(w => w.includes(','))) return null
  const code = resolveSegment(scopes[0] ?? '', true)
  return (code === 'US' || code === 'CA') && scopes.every(w => resolveSegment(w, true) === code) ? code : null
}

const STREET_START = /^#?(?:\d{1,5}[a-z]?\s*[-–/]\s*)?\d{1,5}[a-z]?\s+[\p{L}\d]/iu
const POSTAL_TAIL = /(?:^|[\s,])([A-Z]\d[A-Z] ?\d[A-Z]\d|\d{5}(?:-\d{4})?)$/i
const postalKey = (code: string) => code.toUpperCase().replace(/\s|-.+$/g, '')
const unitKey = (text: string) => /(?:\b(?:suite|ste|unit|apt)\.?\s*#?\s+|#\s*)([\d][a-z\d-]*)\b/i.exec(text)?.[1].toUpperCase()

// Region postal prefixes from libaddressinput's US and CA sub_zips metadata.
// An ISO country code can also be a state abbreviation; postal shape alone cannot distinguish them.
const POSTAL_REGION: Record<string, RegExp> = {
  'US-al': /^(?:3[56])/, 'US-ak': /^(?:99[5-9])/, 'US-az': /^(?:8[56])/, 'US-ar': /^(?:71[6-9]|72)/,
  'US-ca': /^(?:9[0-5]|96[01])/, 'US-co': /^(?:8[01])/, 'US-ct': /^(?:06)/, 'US-de': /^(?:19[7-9])/,
  'US-dc': /^(?:20[02-5]|569)/, 'US-fl': /^(?:3[23]|34[1-9])/, 'US-ga': /^(?:3[01]|398|39901)/, 'US-hi': /^(?:967[0-8]|9679[0-8]|968)/,
  'US-id': /^(?:83[2-9])/, 'US-il': /^(?:6[0-2])/, 'US-in': /^(?:4[67])/, 'US-ia': /^(?:5[0-2])/,
  'US-ks': /^(?:6[67])/, 'US-ky': /^(?:4[01]|42[0-7])/, 'US-la': /^(?:70|71[0-5])/, 'US-me': /^(?:039|04)/,
  'US-md': /^(?:20[6-9]|21)/, 'US-ma': /^(?:01|02[0-7]|05501|05544)/, 'US-mi': /^(?:4[89])/, 'US-mn': /^(?:55|56[0-7])/,
  'US-ms': /^(?:38[6-9]|39[0-7])/, 'US-mo': /^(?:6[3-5])/, 'US-mt': /^(?:59)/, 'US-ne': /^(?:6[89])/,
  'US-nv': /^(?:889|89)/, 'US-nh': /^(?:03[0-8])/, 'US-nj': /^(?:0[78])/, 'US-nm': /^(?:87|88[0-4])/,
  'US-ny': /^(?:1[0-4]|06390|00501|00544)/, 'US-nc': /^(?:2[78])/, 'US-nd': /^(?:58)/, 'US-oh': /^(?:4[3-5])/,
  'US-ok': /^(?:7[34])/, 'US-or': /^(?:97)/, 'US-pa': /^(?:1[5-8]|19[0-6])/, 'US-ri': /^(?:02[89])/,
  'US-sc': /^(?:29)/, 'US-sd': /^(?:57)/, 'US-tn': /^(?:37|38[0-5])/, 'US-tx': /^(?:7[5-9]|885|73301|73344)/,
  'US-ut': /^(?:84)/, 'US-vt': /^(?:05)/, 'US-va': /^(?:201|2[23]|24[0-6])/, 'US-wa': /^(?:98|99[0-4])/,
  'US-wv': /^(?:24[7-9]|2[56])/, 'US-wi': /^(?:5[34])/, 'US-wy': /^(?:82|83[01]|83414)/, 'CA-ab': /^(?:T)/,
  'CA-bc': /^(?:V)/, 'CA-mb': /^(?:R)/, 'CA-nb': /^(?:E)/, 'CA-nl': /^(?:A)/,
  'CA-nt': /^(?:X0E|X0G|X1A)/, 'CA-ns': /^(?:B)/, 'CA-nu': /^(?:X0A|X0B|X0C)/, 'CA-on': /^(?:K|L|M|N|P)/,
  'CA-pe': /^(?:C)/, 'CA-qc': /^(?:G|H|J|K1A)/, 'CA-sk': /^(?:S|R8A)/, 'CA-yt': /^(?:Y)/,
}

type StreetAddress = { street: string; postal: string | null; region: string; unit?: string }

export function countryStreet(address: string, scope: CountryScope): StreetAddress | null {
  if (address.length > 240 || !STREET_START.test(address)) return null
  const [street, extra] = streetKeys(address)
  if (!street || extra) return null
  const parts = address.split(',').map(p => p.trim()).filter(Boolean)
  const writtenCountry = resolveSegment(parts.at(-1) ?? '', true)
  if (writtenCountry && writtenCountry !== scope) return null
  const localAddress = writtenCountry ? parts.slice(0, -1).join(', ') : address
  const postal = POSTAL_TAIL.exec(localAddress.replace(/[.\s]+$/, ''))
  const place = addressGeography(postal ? localAddress.slice(0, postal.index) : localAddress)
  const verdict = placeAgreement(place, [scope === 'US' ? 'United States' : 'Canada'])
  if (verdict === 'mismatch') return null
  const words = place.split(/[\s,]+/)
  for (let n = Math.min(4, words.length - 1); n > 0; n--) {
    const regionName = words.slice(-n).join(' ')
    const region = regionOf(regionName)
    if (!region) continue
    if (countryOfRegion(region) !== scope) return null
    if (postal) {
      const code = postalKey(postal[1])
      const formatMatches = scope === 'US' ? /^\d{5}$/.test(code) : /^[A-Z]\d[A-Z]\d[A-Z]\d$/.test(code)
      if (!formatMatches || !POSTAL_REGION[region]?.test(code)) return null
    } else if (verdict !== 'agrees') return null
    return { street, postal: postal ? postalKey(postal[1]) : null, region, unit: unitKey(address) }
  }
  return null
}

export function evidenceStreetAgreement(address: StreetAddress, evidence: string, scope: CountryScope): 'agrees' | 'conflict' | 'unknown' {
  const streets = streetKeys(evidence)
  if (!streets.length) return 'unknown'
  if (!streets.includes(address.street)) return 'conflict'
  if (streets.length !== 1) return 'unknown'
  const parts = evidence.split(',')
  const writtenCountry = parts.length > 1 && resolveSegment(parts.at(-1) ?? '', true)
  if (writtenCountry && writtenCountry !== scope) return 'conflict'
  if (writtenCountry) parts.pop()
  const unit = unitKey(evidence)
  if (address.unit && unit && address.unit !== unit) return 'conflict'
  const localAddress = parts.join(',').trim().replace(/[.\s]+$/, '')
  const postal = POSTAL_TAIL.exec(localAddress)
  const place = addressGeography(postal ? localAddress.slice(0, postal.index) : localAddress)
  const words = place.split(/[\s,]+/)
  let evidenceRegion: string | null = null
  // Publisher evidence can omit the city, leaving the region as the whole place.
  for (let n = Math.min(4, words.length); n > 0; n--) {
    evidenceRegion = regionOf(words.slice(-n).join(' '))
    if (evidenceRegion) break
  }
  if (evidenceRegion && (countryOfRegion(evidenceRegion) !== scope || evidenceRegion !== address.region)) return 'conflict'
  if (!address.postal || !postal) return 'unknown'
  return postalKey(postal[1]) === address.postal ? 'agrees' : 'conflict'
}
