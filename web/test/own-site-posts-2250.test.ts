// #2250: a company's own posts, as its website's feed lists them, for the one look for a dated sign. Production 2026-12-24: of 242
// shown leads with a website and no dated proof, 110 sites publish an RSS or Atom feed. The home page and feed are a company's own
// public pages as dazl read them (fixtures/lead-dates-2250/own-feed.json, names, ids and links replaced).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { declaredFeeds, ownSitePosts } from '../lib/search/own-site-posts.ts'

const fx = JSON.parse(readFileSync(new URL('./fixtures/lead-dates-2250/own-feed.json', import.meta.url), 'utf8')) as { home: string; feed: string }
const lookup = async () => [{ address: '93.184.216.34', family: 4 }]
const HTML = 'text/html; charset=UTF-8', RSS = 'application/rss+xml; charset=UTF-8'
const HOME = 'https://www.fieldcrew.example/', FEED = 'https://www.fieldcrew.example/feed/'
// The website as it answers: its bare address sends every path to the same path on www, as most sites do; each www address serves
// what the test gives it, and anything else is not found. Records every address asked for.
function site(pages: Record<string, [string, string] | number>) {
  const asked: string[] = []
  const fetchImpl = (async (url: string) => {
    asked.push(url)
    const u = new URL(url)
    if (u.hostname === 'fieldcrew.example') return new Response(null, { status: 301, headers: { location: `https://www.fieldcrew.example${u.pathname}` } })
    const page = pages[url]
    if (typeof page === 'number') return new Response(null, { status: page })
    return page ? new Response(page[1], { status: 200, headers: { 'content-type': page[0] } })
      : new Response('<!DOCTYPE html><html><body>Page not found</body></html>', { status: 404, headers: { 'content-type': HTML } })
  }) as typeof fetch
  return { asked, deps: { fetchImpl, lookup } }
}
const newest = { url: 'https://www.fieldcrew.example/2026/12/02/fieldcrew-acquires-plotline/', title: 'Fieldcrew Acquires Plotline–a WordPress Design AI Agent', date: '2026-12-02' }

test('#2250 the posts come from the feed the home page declares, never its comments feed', async () => {
  // The home page declares its posts feed, its comments feed and a search description: only the first lists posts.
  assert.deepEqual(declaredFeeds(fx.home, HOME), [FEED])
  const news = fx.home.replace(`href="${FEED}"`, 'href="https://www.fieldcrew.example/news/feed/"')
  const { asked, deps } = site({ [HOME]: [HTML, news], 'https://www.fieldcrew.example/news/feed/': [RSS, fx.feed] })
  const posts = await ownSitePosts('fieldcrew.example', deps)
  assert.deepEqual(posts.map(p => p.date), ['2026-12-02', '2026-11-09', '2026-10-21', '2026-08-31'])
  assert.deepEqual(posts[0], newest)
  assert.deepEqual(asked, ['https://fieldcrew.example/', HOME, 'https://www.fieldcrew.example/news/feed/'])
})

test('#2250 a site whose home page declares no feed, or refuses the read, is asked for one at /feed/', async () => {
  const bare = fx.home.replace(/<link rel="alternate"[^>]*>\n/g, '')
  for (const home of [[HTML, bare] as [string, string], 403]) {
    const { asked, deps } = site({ [HOME]: home, [FEED]: [RSS, fx.feed] })
    const posts = await ownSitePosts('fieldcrew.example', deps)
    assert.deepEqual([posts.length, posts[0], asked.at(-1)], [4, newest, FEED])
  }
})

test('#2250 a feed item that links to another website is not the company\'s post', async () => {
  const moved = fx.feed.replace('https://www.fieldcrew.example/2026/11/09/meet-quickframe/', 'https://quickframe.example/2026/11/09/meet-quickframe/')
  const { deps } = site({ [HOME]: [HTML, fx.home], [FEED]: [RSS, moved] })
  assert.deepEqual((await ownSitePosts('fieldcrew.example', deps)).map(p => p.date), ['2026-12-02', '2026-10-21', '2026-08-31'])
})
