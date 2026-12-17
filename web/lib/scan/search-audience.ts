import { SIGNAL_LABEL, SKIP_LABEL } from './brief-parts.ts'
import { regionOf, resolveSegment } from './countries.ts'
import { ISO_3166_1 } from './icp.ts'

// A language-specific place spelling is a retrieval hint only. Never use this
// table as proof of the country on a company's page or an inferred lead.
const localNames = new Map<string, string>()
const nameKey = (value: string) => value.normalize('NFC').trim().toLowerCase()
function translatedCountry(value: string): string | null {
  if (!localNames.size) {
    for (const locale of ['fr', 'es', 'de']) {
      const regions = new Intl.DisplayNames([locale], { type: 'region', fallback: 'none' })
      for (const code of ISO_3166_1) {
        const label = regions.of(code)
        if (label) localNames.set(nameKey(label), code)
      }
    }
  }
  return localNames.get(nameKey(value)) ?? null
}

export function countryName(value: string) {
  const place = value.trim().replace(/[.!?]+$/, '')
  if (!place || regionOf(place)) return null
  return resolveSegment(place, true) ?? translatedCountry(place)
}

// Match a place field or the object of a location preposition, not a country
// word anywhere in a company name or an offer.
export function marketCountry(text: string): string | null {
  const place = text.split(/(?:^|\s)(?:in|en|au|aux|near)\s+|,\s*/iu).at(-1)!
    .split(/\s+(?:with|having|avec|con|mit)\s+/iu, 1)[0].trim().replace(/[.!?]+$/, '')
  return countryName(place)
}

// Use the same list boundaries for both the reviewed and edited audience.
export const conjunction = /\s+(?:and|or|et|ou|y|o|und|oder)\s+/iu
const exclusionWord = /(?:^|[\s,;])(?:excluding|exclude|except(?:\s+for)?|sauf|hors|excepto|salvo|außer|ausser|ohne|but\s+not(?!\s+only)|mais\s+pas(?!\s+seulement)|pero\s+no(?!\s+solo)|aber\s+nicht(?!\s+nur)|pas\s+(?:en|au|aux|à)|no\s+en|nicht\s+in|not(?=\s+(?:(?:based|located)\s+)?(?:in|near|around)\s)|(?<=,\s?)not(?!\s+only))(?=\s|:)/iu

function firstExclusion(audience: string) {
  const explicit = exclusionWord.exec(audience)
  // "Outside sales reps in …" describes the role. Only split before an actual country.
  const outside = /(?:^|[\s,;])outside(?:\s+of)?\s+/iu.exec(audience)
  if (!outside || (explicit && explicit.index < outside.index)) return explicit
  const place = audience.slice(outside.index + outside[0].length).split(/[;,]/, 1)[0].split(conjunction, 1)[0]
  return countryName(place) ? outside : explicit
}

// A manually edited search need not carry the generated labels. Do the same
// split for the market, boards, buyer roles and evidence checks. The full
// original brief still goes to the planner and contains every exclusion.
export function audienceParts(brief: string) {
  const [wanted, ...omitted] = brief.split('. ' + SKIP_LABEL)
  const audience = wanted.split('. ' + SIGNAL_LABEL, 1)[0]
  const exclusion = firstExclusion(audience)
  if (!exclusion) return { query: audience, omitted }
  omitted.push(audience.slice(exclusion.index + exclusion[0].length))
  return { query: audience.slice(0, exclusion.index).trim(), omitted }
}

export const positiveBrief = (brief: string) => audienceParts(brief).query
