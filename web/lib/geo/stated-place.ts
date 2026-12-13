// A place as somebody WROTE it ("London, Ontario", "Oakville, ON", "Paris, France"): the name before the first comma and whatever
// region / country the words after it state, read with the country and region data tables (lib/scan/countries.ts). No lookup.
import { regionOf, resolveSegment, countryOfRegion } from '../scan/countries.ts'
import type { StatedPlace } from './place-registry.ts'

export function statedPlaceOf(text: string): StatedPlace | null {
  const parts = text.split(',').map(x => x.trim()).filter(Boolean)
  if (parts.length === 0) return null
  const out: StatedPlace = { name: parts[0], region: null, region_code: null, country_code: null }
  parts.slice(1).forEach((seg, i, rest) => {
    const r = regionOf(seg)
    if (r) { out.region_code ??= r.toUpperCase(); out.region ??= seg; out.country_code ??= countryOfRegion(r); return }
    const c = resolveSegment(seg, i === rest.length - 1)
    if (c) { out.country_code = c; return }
    out.region ??= seg   // a region the tables do not carry ("Maharashtra"): compared by name
  })
  return out
}
