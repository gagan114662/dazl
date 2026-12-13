// Is a place somebody wrote "the same area" as the place a request asked for? One rule for every pair of places on earth, read only from
// what the place resolver returned for each (lib/geo/resolve-place.ts): the levels the map lists above a place (its district, city,
// county; its state or province; its country), its bounding box and its coordinates. No place is named in this file.
//   same       the two are one place (one of its names, in the same region and country, on the same ground)
//   inside     the written place lies in the asked place: the map lists the asked place above it, or (when no level of the map links
//              the two) its centre lies within the asked place's box; for an asked city the box is widened by a margin that scales
//              with the box, because a district's centre can sit just past the edge the map draws for its city
//   around     the asked place lies in the written one (the written place is the asked place's own county, region or country)
//   elsewhere  neither: another country, another region, another municipality, or a point outside the box
//   unknown    the map's answer does not say (no country)
// Two municipalities with different names are two places however close they are: a neighbouring town is never "the same area".
// Pure (no node:, no network).
import { foldPlace, namesOf, sameName, type ResolvedPlace } from './place-registry.ts'

export type AreaRelation = 'same' | 'inside' | 'around' | 'elsewhere' | 'unknown'

// The margin around an asked city's box, as a share of the box's half-width and half-height.
export const AREA_MARGIN = 0.2

const regionId = (p: ResolvedPlace): string | null => p.region_code ?? (p.region ? `name:${foldPlace(p.region)}` : null)
// A state or a province itself (the map's first level under the country), as against a named area inside one. A city the map also lists
// as its own state or province, with the same extent, is that region too.
const firstLevel = (p: ResolvedPlace): boolean => (p.kind === 'region' || !!p.alsoRegion) && !!p.region && namesOf(p).includes(foldPlace(p.region))
const municipality = (p: ResolvedPlace): boolean => p.kind === 'city'
// The names of the levels the map lists above a place. An answer saved before those were kept still names the city of a district.
const above = (p: ResolvedPlace): string[] => p.within ?? (p.city && foldPlace(p.city) !== foldPlace(p.name) ? [foldPlace(p.city)] : [])
const listedAbove = (outer: ResolvedPlace, inner: ResolvedPlace): boolean => { const up = above(inner); return namesOf(outer).some(n => up.includes(n)) }
function inBox(box: [number, number, number, number], lat: number, lon: number, margin: number): boolean {
  const [south, north, west, east] = box
  const dLat = ((north - south) / 2) * margin, dLon = ((east - west) / 2) * margin
  return lat >= south - dLat && lat <= north + dLat && lon >= west - dLon && lon <= east + dLon
}
const boxSize = (p: ResolvedPlace): number => (p.bbox ? (p.bbox[1] - p.bbox[0]) * (p.bbox[3] - p.bbox[2]) : 0)
// Two readings of one name are one place when either's centre lies in the other's box.
const overlap = (a: ResolvedPlace, b: ResolvedPlace): boolean => (!!a.bbox && inBox(a.bbox, b.lat, b.lon, AREA_MARGIN)) || (!!b.bbox && inBox(b.bbox, a.lat, a.lon, AREA_MARGIN))

export function placeRelation(asked: ResolvedPlace, stated: ResolvedPlace): AreaRelation {
  if (!asked.country_code || !stated.country_code) return 'unknown'
  if (asked.country_code !== stated.country_code) return 'elsewhere'
  if (asked.kind === 'country') return stated.kind === 'country' ? 'same' : 'inside'
  if (stated.kind === 'country') return 'around'
  const ar = regionId(asked), sr = regionId(stated)
  if (firstLevel(asked)) {
    if (firstLevel(stated)) return ar === sr ? 'same' : 'elsewhere'
    if (sr) return sr === ar ? 'inside' : 'elsewhere'
    return asked.bbox && inBox(asked.bbox, stated.lat, stated.lon, 0) ? 'inside' : 'elsewhere'
  }
  if (firstLevel(stated)) {
    if (ar) return ar === sr ? 'around' : 'elsewhere'
    return stated.bbox && inBox(stated.bbox, asked.lat, asked.lon, 0) ? 'around' : 'elsewhere'
  }
  // both below a state or province: in two different ones they are two places
  if (ar && sr && ar !== sr) return 'elsewhere'
  // one name, one region: one place when the map lists one above the other or their ground overlaps (two towns of one name in one state are two)
  if (sameName(asked, stated) && (listedAbove(asked, stated) || listedAbove(stated, asked) || overlap(asked, stated))) return 'same'
  if (listedAbove(asked, stated)) return 'inside'
  if (listedAbove(stated, asked)) return 'around'
  // two municipalities, or a district the map places in a municipality that is not the asked one
  if (municipality(asked) && (municipality(stated) || (stated.kind === 'district' && !!stated.city))) return 'elsewhere'
  // no level of the map links them: the boxes and the centres decide, the smaller place lying in the larger
  if (asked.bbox && boxSize(asked) >= boxSize(stated)) return inBox(asked.bbox, stated.lat, stated.lon, municipality(asked) ? AREA_MARGIN : 0) ? 'inside' : 'elsewhere'
  if (stated.bbox && !municipality(stated)) return inBox(stated.bbox, asked.lat, asked.lon, 0) ? 'around' : 'elsewhere'
  return 'elsewhere'
}
