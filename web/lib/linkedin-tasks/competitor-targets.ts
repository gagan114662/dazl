export const MAX_COMPETITOR_TARGETS = 5

export function competitorTarget(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'https:' || !['linkedin.com', 'www.linkedin.com'].includes(url.hostname) || url.username || url.password || url.port) return null
    const match = /^\/(company|in)\/([A-Za-z0-9%_.-]{1,100})\/?$/.exec(url.pathname)
    return match && !(match[1] === 'in' && match[2].length < 2) && !/%(?:2f|5c|2e)/i.test(match[2])
      ? `https://www.linkedin.com/${match[1]}/${match[2].toLowerCase()}/` : null
  } catch { return null }
}

export function competitorTargets(raw: unknown): { targets: string[] } | { error: 'invalid_target' | 'too_many_targets' } {
  if (!Array.isArray(raw)) return { error: 'invalid_target' }
  const targets: string[] = []
  for (const value of raw) {
    const target = competitorTarget(value)
    if (!target) return { error: 'invalid_target' }
    if (!targets.includes(target)) targets.push(target)
  }
  return targets.length > MAX_COMPETITOR_TARGETS ? { error: 'too_many_targets' } : { targets }
}

export function savedCompetitorTargets(profile: unknown): string[] {
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return []
  const parsed = competitorTargets((profile as Record<string, unknown>).competitor_targets)
  return 'targets' in parsed ? parsed.targets : []
}

export function competitorSearchBrief(raw: unknown): string {
  const parsed = competitorTargets(raw)
  if ('error' in parsed || !parsed.targets.length) return ''
  return `The seller confirmed these LinkedIn profiles as competitors or experts: ${JSON.stringify(parsed.targets)}. Search for posts published by these profiles in the last 30 days. A profile, a post about the same topic, or a search snippet alone does not establish who wrote a post or who engaged with it. Do not invent dates, authors, reactions or comments. People who engaged are potential buyers only when their identity, engagement and fit are established separately.`
}
