import { addressGeography, streetKeys } from '../scan/contact-agreement.ts'
import { countryFromField, countryOfRegion, regionOf, resolveSegment } from '../scan/countries.ts'
import { placeAgreement } from '../scan/place-agreement.ts'

type CountryScope = 'US' | 'CA'

export function countryStreetScope(where: readonly string[]): CountryScope | null {
  const scopes = where.filter(w => w.trim())
  const code = resolveSegment(scopes[0] ?? '', true)
  return (code === 'US' || code === 'CA') && scopes.every(w => resolveSegment(w, true) === code) ? code : null
}

const STREET_START = /^#?(?:\d{1,5}[a-z]?\s*[-–/]\s*)?\d{1,5}[a-z]?\s+[\p{L}\d]/iu
const POSTAL_TAIL = /(?:^|[\s,])([A-Z]\d[A-Z] ?\d[A-Z]\d|\d{5}(?:-\d{4})?)$/i
const postalKey = (code: string) => code.toUpperCase().replace(/\s|-.+$/g, '')
const unitKey = (text: string) => /(?:\b(?:suite|ste|unit|apt)\.?\s*#?\s+|#\s*)([\d][a-z\d-]*)\b/i.exec(text)?.[1].toUpperCase()

type StreetAddress = { street: string; postal: string | null; unit?: string }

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
    // When the region code also names a country, postal shape alone cannot
    // disambiguate it: foreign addresses can have five-digit postcodes too.
    if (postal && /^\d/.test(postal[1]) !== (scope === 'US')) return null
    if ((!postal || (countryFromField(regionName) && writtenCountry !== scope)) && verdict !== 'agrees') return null
    return { street, postal: postal ? postalKey(postal[1]) : null, unit: unitKey(address) }
  }
  return null
}

export function evidenceStreetAgreement(address: StreetAddress, evidence: string): 'agrees' | 'conflict' | 'unknown' {
  const streets = streetKeys(evidence)
  if (!streets.length) return 'unknown'
  if (!streets.includes(address.street)) return 'conflict'
  if (streets.length !== 1) return 'unknown'
  const parts = evidence.split(',')
  if (parts.length > 1 && resolveSegment(parts.at(-1) ?? '', true)) parts.pop()
  const unit = unitKey(evidence)
  if (address.unit && unit && address.unit !== unit) return 'conflict'
  const postal = POSTAL_TAIL.exec(parts.join(',').trim().replace(/[.\s]+$/, ''))
  if (!address.postal || !postal) return 'unknown'
  return postalKey(postal[1]) === address.postal ? 'agrees' : 'conflict'
}
