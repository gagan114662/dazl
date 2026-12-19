import { lookalikeTarget } from './lookalike-block.ts'
import { fallbackIcp, type Icp } from './icp.ts'

// A saved buyer is not approval for a new typed search. Only negative constraints
// and research provenance carry; positive targeting comes from the request itself.
// A reviewed editor or manual-target submission already supplies this play's target.
export function requestTarget(query: string, profile: Icp | null, reviewed: boolean): Icp | null {
  if (reviewed || query.length < 3) return profile
  const block = profile?.lookalike
  if (profile && block && !block.exclusionsOnly) {
    const { query: proposed, ...criteria } = lookalikeTarget(block)
    // Only this proposal's generated fields carry over. It remains unreviewed,
    // and changing the brief keeps only the exclusion keys, as for any new search.
    if (query === proposed) return {
      ...fallbackIcp(query), ...criteria, lookalike: block, exclude: profile.exclude,
      ...(profile.carry_exclude ? { carry_exclude: profile.carry_exclude } : {}),
      ...(profile.research ? { research: profile.research } : {}),
    }
  }
  const target = query.trim().replace(/^(?:find|show me|look for)\s+/i, '')
  if (/^(?:(?:a|an|the|some)\s+)?(?:leads?|prospects?|customers?|clients?|buyers?|business(?:es)?|compan(?:y|ies)|accounts?|people|persons?)(?:\s+(?:in|near)\b|$)/i.test(target) ||
      /\b(?:in\s+my\s+area|near\s+me)\b/i.test(target)) return profile
  return {
    ...fallbackIcp(query),
    exclude: profile?.exclude ?? [],
    ...(profile?.carry_exclude ? { carry_exclude: profile.carry_exclude } : {}),
    ...(profile?.research ? { research: profile.research } : {}),
    ...(profile?.lookalike ? { lookalike: { ...profile.lookalike, f: [], exclusionsOnly: true as const } } : {}),
  }
}

export function queryProfileOrigin(input: { icp?: string | null; icpReviewed?: boolean; icpFromQuery?: boolean; icpRetained?: boolean }): number {
  return input.icpRetained === true || input.icpReviewed === true ? 4 : input.icpFromQuery === true ? 2 : 3
}
