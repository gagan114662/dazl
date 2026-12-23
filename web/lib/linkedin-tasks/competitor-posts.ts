import { competitorTarget } from './competitor-targets.ts'
import { taskUrlOk } from './limits.ts'

const MAX_POST_AGE_MS = 30 * 86_400_000

function authorProfile(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const url = new URL(raw)
    if (!/^(?:www\.|[a-z]{2,3}\.)?linkedin\.com$/i.test(url.hostname)) return null
    url.hostname = 'www.linkedin.com'
    return competitorTarget(url.href)
  } catch { return null }
}

export function verifiedCompetitorPost(url: unknown, structured: unknown, targets: readonly string[], now: number): { url: string; published_at: string } | null {
  const postUrl = taskUrlOk('post_engagement', url)
  if (!postUrl || !Array.isArray(structured) || !Number.isFinite(now)) return null
  const confirmed = new Set(targets.map(competitorTarget).filter((value): value is string => !!value))
  for (const raw of structured) {
    if (typeof raw !== 'string' || raw.length > 40_000) continue
    let value: unknown
    try { value = JSON.parse(raw) } catch { continue }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const post = value as Record<string, unknown>
    if (post['@type'] !== 'SocialMediaPosting' || taskUrlOk('post_engagement', post['@id']) !== postUrl) continue
    const author = post.author && typeof post.author === 'object' && !Array.isArray(post.author) ? post.author as Record<string, unknown> : null
    const profile = authorProfile(author?.url)
    if (!profile || !confirmed.has(profile) || typeof post.datePublished !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(post.datePublished)) continue
    const published = Date.parse(post.datePublished)
    if (!Number.isFinite(published) || new Date(published).toISOString().slice(0, 10) !== post.datePublished.slice(0, 10) || published > now || now - published > MAX_POST_AGE_MS) continue
    return { url: postUrl, published_at: new Date(published).toISOString() }
  }
  return null
}
