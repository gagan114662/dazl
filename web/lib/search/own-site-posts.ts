import { fetchPublicHtml, type PublicFetchDeps } from '../net/public-fetch.ts'
import { isFeed, parseFeed } from '../sources/rss.ts'
import { sameWebsite } from './buyer-candidate-filter.ts'

// What a company published on its own website, as the site's own feed lists it (#2250). Production 2026-12-24: of 242 shown leads
// with a website and no dated proof, 110 sites publish an RSS or Atom feed, 74 with a post of their own in the last year. A web search
// for a dated sign rarely returns those posts. The feed date only chooses which posts to read: a post's day is what its own page states.
export interface SitePost { url: string; title: string; date: string | null }

const FEED_TYPE = /^application\/(?:rss|atom)\+xml$/i
const FEED_ACCEPT = 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8'
const attr = (tag: string, name: string): string | null => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag)
  return m ? (m[1] ?? m[2] ?? m[3]) : null
}

// The feeds a page declares for its site: <link rel="alternate"> with a feed type. A comments feed lists replies to posts, not posts.
export function declaredFeeds(html: string, base: string): string[] {
  const out: string[] = []
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    if (!(attr(tag, 'rel') ?? '').toLowerCase().split(/\s+/).includes('alternate') || !FEED_TYPE.test((attr(tag, 'type') ?? '').trim())) continue
    const href = attr(tag, 'href')
    if (!href || /comment/i.test(href) || /comment/i.test(attr(tag, 'title') ?? '')) continue
    try {
      const u = new URL(href.replace(/&amp;/g, '&'), base)
      if (u.protocol === 'https:' || u.protocol === 'http:') out.push(u.href)
    } catch { /* not an address */ }
  }
  return [...new Set(out)]
}

// The posts on this website that its feed lists, in the feed's order: the first of up to two feeds the home page declares that lists
// any, else the address most sites publish one at (/feed/, also when the home page cannot be read). Items that link to another
// website are not this company's posts. Any failure to read is no posts. The reads share one 10-second limit: the look for a dated
// sign waits for them beside its search.
export async function ownSitePosts(site: string, deps: PublicFetchDeps = {}): Promise<SitePost[]> {
  const host = site.toLowerCase()
  const end = Date.now() + 10_000, left = () => Math.max(1, end - Date.now())
  const home = await fetchPublicHtml(`https://${host}/`, { timeoutMs: left(), ...deps })
  const base = 'html' in home ? home.finalUrl : `https://${host}/`
  const feeds = [...('html' in home ? declaredFeeds(home.html, base).slice(0, 2) : []), new URL('/feed/', base).href]
  for (const url of new Set(feeds)) {
    if (Date.now() >= end) break
    const read = await fetchPublicHtml(url, { timeoutMs: left(), maxBytes: 1_500_000, accept: null, acceptHeader: FEED_ACCEPT, ...deps })
    if (!('html' in read) || !isFeed(read.html)) continue
    const posts = parseFeed(read.html, 30).filter(p => { try { return sameWebsite(new URL(p.url).hostname, host) } catch { return false } })
    if (posts.length) return posts.map(({ url, title, date }) => ({ url, title, date }))
  }
  return []
}
