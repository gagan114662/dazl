import { competitorTarget } from './competitor-targets.ts'
import { taskUrlOk } from './limits.ts'

const MAX_POST_AGE_MS = 30 * 86_400_000

// LinkedIn serves one page under country hosts too (uk.linkedin.com); the extension opens www.linkedin.com only.
function onWww(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const url = new URL(raw)
    if (!/^(?:www\.|[a-z]{2,3}\.)?linkedin\.com$/i.test(url.hostname)) return null
    url.hostname = 'www.linkedin.com'
    return url.href
  } catch { return null }
}

export const linkedinPostUrl = (raw: unknown): string | null => taskUrlOk('post_engagement', onWww(raw))

// A post's own address starts with its author's public name: /posts/<name>_<words>-activity-<id>. That this name is the author's
// page or profile name is an assumption the anonymised production read (2026-12) cannot prove; when it is wrong, posts are refused.
const addressName = (postUrl: string): string | undefined => /^\/posts\/([A-Za-z0-9%.-]{1,100})_/.exec(new URL(postUrl).pathname)?.[1]?.toLowerCase()

// Whether a post's address names one of the confirmed targets, of either kind.
export function addressNamesTarget(postUrl: string, targets: readonly string[]): boolean {
  const name = addressName(postUrl)
  return !!name && targets.some(target => competitorTarget(target)?.endsWith(`/${name}/`))
}

// LinkedIn's markup for a post by a company page can leave the author's link out (a production read, 2026-12), so the address
// stands in for that link, and only for an author of the target's own kind: a company page for /company/, a person for /in/.
function addressAuthor(postUrl: string, type: unknown, targets: ReadonlySet<string>): string | null {
  const name = addressName(postUrl)
  const kind = type === 'Organization' ? 'company' : type === 'Person' ? 'in' : null
  const target = name && kind ? `https://www.linkedin.com/${kind}/${name}/` : null
  return target && targets.has(target) ? target : null
}

// The post, its publication instant and the confirmed competitor who wrote it, read from the post page's own JSON-LD; null unless a
// SocialMediaPosting for this very post names a confirmed target as its author and was published in the last 30 days.
export function verifiedCompetitorPost(url: unknown, structured: unknown, targets: readonly string[], now: number): { url: string; published_at: string; competitor: string } | null {
  const postUrl = linkedinPostUrl(url)
  if (!postUrl || !Array.isArray(structured) || !Number.isFinite(now)) return null
  const confirmed = new Set(targets.map(competitorTarget).filter((value): value is string => !!value))
  for (const raw of structured) {
    if (typeof raw !== 'string' || raw.length > 40_000) continue
    let value: unknown
    try { value = JSON.parse(raw) } catch { continue }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const post = value as Record<string, unknown>
    if (post['@type'] !== 'SocialMediaPosting' || linkedinPostUrl(post['@id']) !== postUrl) continue
    const author = post.author && typeof post.author === 'object' && !Array.isArray(post.author) ? post.author as Record<string, unknown> : null
    if (!author) continue
    const linked = competitorTarget(onWww(author.url))
    const competitor = linked ? (confirmed.has(linked) ? linked : null) : author.url === undefined ? addressAuthor(postUrl, author['@type'], confirmed) : null
    if (!competitor || typeof post.datePublished !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(post.datePublished)) continue
    const published = Date.parse(post.datePublished)
    if (!Number.isFinite(published) || new Date(published).toISOString().slice(0, 10) !== post.datePublished.slice(0, 10) || published > now || now - published > MAX_POST_AGE_MS) continue
    return { url: postUrl, published_at: new Date(published).toISOString(), competitor }
  }
  return null
}
