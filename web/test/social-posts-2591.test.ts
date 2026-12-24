// #2591 row 5: Reddit and X posts where people ask for help, read-only, each with its link and the platform's own date, off unless
// DAZL_SOCIAL_SIGNALS=1. Owner rules for every row: nothing is sent, spend and turn caps, off by default until its check passes.
//
// Fixtures are real platform answers. x-oembed-2117917251579838888.json: X's public oEmbed answer for a post by a company account,
// as it answered on 2026-12-23. reddit-comments-2gmzqe.json: Reddit's answer for one post's comments listing, as recorded in PRAW's
// public test cassettes (Reddit refused every read from our own servers), trimmed to the post's fields, with the poster's username
// replaced. Reddit answers /comments/<id>.json with the same listing shape.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { answerVenuesAside } from './helpers/venues-aside.ts'
answerVenuesAside()
process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const social = await import('../lib/search/social-posts.ts').catch(() => null)
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const fixture = (name: string) => readFileSync(new URL(`./fixtures/social-posts-2591/${name}`, import.meta.url), 'utf8')
const REDDIT = fixture('reddit-comments-2gmzqe.json'), X = fixture('x-oembed-2117917251579838888.json')
const REDDIT_POST = 'https://www.reddit.com/r/redditdev/comments/2gmzqe/praw_https_enabled_praw_testing_needed/'
const X_POST = 'https://x.com/githubstatus/status/2117917251579838888'
const ASKED = 'This change requires some testers to see if there any issues that did not come up from our set of unit tests.'

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> }
// The platforms' read addresses answer with the recorded readings; anything else is a request this lane must not make.
function platforms(calls: Call[], answers: { reddit?: Response | (() => Response); x?: Response | (() => Response) } = {}) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    calls.push({ url: url.href, method: init?.method ?? 'GET', body: init?.body ?? null, headers: Object.fromEntries(new Headers(init?.headers).entries()) })
    const pick = (a: Response | (() => Response) | undefined, raw: string) => a ? (typeof a === 'function' ? a() : a) : new Response(raw, { headers: { 'content-type': 'application/json' } })
    if (url.hostname === 'www.reddit.com' && url.pathname === '/comments/2gmzqe.json') return pick(answers.reddit, REDDIT)
    if (url.hostname === 'www.reddit.com') return new Response('[]', { headers: { 'content-type': 'application/json' } })
    if (url.hostname === 'publish.x.com' && url.pathname === '/oembed' && url.searchParams.get('url') === X_POST) return pick(answers.x, X)
    throw new Error('unexpected request ' + url.href)
  }
}
const page = (url: string) => ({ url, title: null, page_age: null, text: null })
const ctx = { offer: 'Hands-on testing of open-source Python libraries before a release', brief: 'Python library maintainers who need testers', location: '', queries: ['need testers for my python library'], category: 'software testing' }

test('#2591: without DAZL_SOCIAL_SIGNALS the lane is off', () => {
  assert.ok(social, 'lib/search/social-posts.ts exists')
  assert.equal(social.socialSignalsEnabled({}), false)
  assert.equal(social.socialSignalsEnabled({ DAZL_SOCIAL_SIGNALS: '0' }), false)
  assert.equal(social.socialSignalsEnabled({ DAZL_SOCIAL_SIGNALS: '1' }), true)
})

test('#2591: only a link to one post is read: listings, searches, profiles and comment links are not posts', () => {
  assert.ok(social)
  assert.deepEqual(social.socialPostRef(REDDIT_POST), { platform: 'reddit', id: '2gmzqe', url: REDDIT_POST })
  assert.deepEqual(social.socialPostRef('https://old.reddit.com/r/redditdev/comments/2gmzqe/'), { platform: 'reddit', id: '2gmzqe', url: 'https://www.reddit.com/r/redditdev/comments/2gmzqe/' })
  assert.deepEqual(social.socialPostRef('https://twitter.com/githubstatus/status/2117917251579838888?s=20'), { platform: 'x', id: '2117917251579838888', url: X_POST })
  for (const notPost of ['https://www.reddit.com/r/redditdev/', 'https://www.reddit.com/search/?q=testers', 'https://www.reddit.com/user/example_poster/',
    'https://www.reddit.com/r/redditdev/comments/2gmzqe/praw_https_enabled_praw_testing_needed/ckkgg8r/', 'https://x.com/githubstatus',
    'https://x.com/search?q=testers', 'https://example.com/r/redditdev/comments/2gmzqe/'])
    assert.equal(social.socialPostRef(notPost), null, notPost)
})

test('#2591: each platform is searched with the request\'s own asking words, or the seller\'s category when the plan has none', () => {
  assert.ok(social)
  assert.deepEqual(social.socialQueries({ queries: ['need testers for my python library'], category: 'software testing', location: '' }),
    ['site:reddit.com need testers for my python library', 'site:x.com need testers for my python library'])
  assert.deepEqual(social.socialQueries({ queries: [], category: 'bookkeeping', location: 'Oakville' }),
    ['site:reddit.com looking for bookkeeping Oakville', 'site:x.com looking for bookkeeping Oakville', 'site:reddit.com recommend bookkeeping Oakville', 'site:x.com recommend bookkeeping Oakville'])
  assert.ok(social.socialQueries({ queries: ['a', 'b', 'c', 'd', 'e'], category: '', location: '' }).length <= social.MAX_SOCIAL_QUERIES)
})

test('#2591: a Reddit post is read from Reddit\'s own record: its permalink, its words and the day Reddit says it was posted', async () => {
  assert.ok(social)
  const calls: Call[] = []
  const post = await social.readSocialPost(social.socialPostRef(REDDIT_POST)!, platforms(calls))
  assert.equal(post?.url, REDDIT_POST)
  assert.equal(post?.date, '2014-09-17')
  assert.equal(post?.poster, 'u/example_poster')
  assert.ok(post?.text.startsWith('[PRAW] HTTPS enabled PRAW testing needed\n'))
  assert.ok(post?.text.includes(ASKED))
})

test('#2591: an X post is read from X\'s public embed: its words, and the day its post number says it was posted', async () => {
  assert.ok(social)
  const calls: Call[] = []
  const post = await social.readSocialPost(social.socialPostRef(X_POST)!, platforms(calls))
  assert.equal(post?.url, X_POST)
  assert.equal(post?.date, '2026-11-04')
  assert.equal(post?.poster, 'GitHub Status (@githubstatus)')
  assert.equal(post?.text, 'We are investigating reports of degraded performance for Git Operations, Issues and Pull Requests https://t.co/lzlUVorGW0')
})

const embedOnly = (calls: Call[]) => async (input: string | URL | Request, init?: RequestInit) => {
  calls.push({ url: String(input), method: init?.method ?? 'GET', body: init?.body ?? null, headers: Object.fromEntries(new Headers(init?.headers).entries()) })
  return new Response(X, { headers: { 'content-type': 'application/json' } })
}

test('#2591: an X embed answer for another post is never joined to the requested post\'s date', async () => {
  assert.ok(social)
  const post = await social.readSocialPost(social.socialPostRef('https://x.com/githubstatus/status/2117917251579838887')!, embedOnly([]))
  assert.equal(post, null)
})

test('#2591: a post found under an old handle keeps the link and handle X answers with', async () => {
  assert.ok(social)
  const post = await social.readSocialPost(social.socialPostRef('https://x.com/oldhandle/status/2117917251579838888')!, embedOnly([]))
  assert.equal(post?.url, X_POST)
  assert.equal(post?.poster, 'GitHub Status (@githubstatus)')
  assert.equal(post?.date, '2026-11-04')
})

// The model's judgement is the stand-in here: what is asserted is what the lane does with it.
async function lane(answer: (prompt: string) => unknown, opts: { today: string; results?: string[]; answers?: Parameters<typeof platforms>[1] }) {
  assert.ok(social)
  const calls: Call[] = [], asked: string[] = [], published: unknown[] = [], counts: Record<string, number>[] = []
  let searched: string[] = []
  const leads = await social.findSocialPosts(ctx, {
    search: async queries => { searched = queries; return (opts.results ?? [REDDIT_POST, X_POST]).map(page) },
    ask: async prompt => { asked.push(prompt); return answer(prompt) },
    publish: lead => { published.push(lead) },
    get: platforms(calls, opts.answers), today: new Date(opts.today), note: c => counts.push(c),
  })
  return { leads, calls, asked, published, counts, searched }
}
const asking = (role: string, quote = ASKED) => (prompt: string) => ({ posts: prompt.includes('PRAW') ? [{ n: JSON.parse(prompt.split('POSTS: ')[1]).findIndex((p: { text: string }) => p.text.includes('PRAW')) + 1, role, quote }] : [] })

test('#2591: a person asking for what the seller offers becomes a lead with the post\'s link, its own words and Reddit\'s date, and a reply through the post', async () => {
  const r = await lane(asking('person_requesting'), { today: '2014-09-20' })
  assert.equal(r.leads.length, 1)
  const [lead] = r.leads
  assert.equal(lead.evidence_url, REDDIT_POST)
  assert.equal(lead.evidence_quote, ASKED)
  assert.equal(lead.signal_date, '2014-09-17')
  assert.equal(lead.date_source, 'page')
  assert.equal(lead.request_reply, 'Reply through the post on reddit.com.')
  assert.equal(lead.person, null)
  assert.equal(lead.email, null)
  assert.deepEqual(r.published, r.leads)
  assert.deepEqual(r.searched, ['site:reddit.com need testers for my python library', 'site:x.com need testers for my python library'])
})

test('#2591: the lane only reads: one GET per post, with no body, cookie or credentials, to the platforms\' public read addresses', async () => {
  const r = await lane(asking('person_requesting'), { today: '2014-09-20' })
  assert.deepEqual(r.calls.map(c => new URL(c.url).hostname).sort(), ['publish.x.com', 'www.reddit.com'])
  for (const c of r.calls) {
    assert.equal(c.method, 'GET', c.url)
    assert.equal(c.body, null, c.url)
    assert.equal(c.headers.cookie, undefined, c.url)
    assert.equal(c.headers.authorization, undefined, c.url)
  }
})

test('#2591: a post dated after today is never shown as fresh: the X post from 2026 is dropped when today is 2014', async () => {
  const r = await lane(() => ({ posts: [{ n: 1, role: 'person_requesting', quote: 'We are investigating reports of degraded performance for Git Operations, Issues and Pull Requests' }] }), { today: '2014-09-20', results: [X_POST] })
  assert.equal(r.leads.length, 0)
  assert.equal(r.asked.length, 0, 'a post that cannot be fresh is not judged at all')
})

test('#2591: a post older than the request window is dropped before any judging', async () => {
  const r = await lane(asking('person_requesting'), { today: '2026-12-23', results: [REDDIT_POST] })
  assert.equal(r.leads.length, 0)
  assert.equal(r.asked.length, 0)
  assert.equal(r.counts[0]?.stale, 1)
})

test('#2591: a quote the post does not print, and a poster selling the service, are not leads', async () => {
  const unprinted = await lane(asking('person_requesting', 'I need a tester for my Python library this week, paid.'), { today: '2014-09-20', results: [REDDIT_POST] })
  assert.equal(unprinted.leads.length, 0)
  const advert = await lane(asking('seller_advertising'), { today: '2014-09-20', results: [REDDIT_POST] })
  assert.equal(advert.leads.length, 0)
})

test('#2591: a platform that refuses the read gives no lead and no guessed date, and the search goes on', async () => {
  const r = await lane(asking('person_requesting'), { today: '2014-09-20', results: [REDDIT_POST], answers: { reddit: () => new Response('', { status: 403 }) } })
  assert.equal(r.leads.length, 0)
  assert.equal(r.asked.length, 0)
  assert.equal(r.counts[0]?.refused, 1)
})

test('#2591: one search reads a bounded number of posts', async () => {
  assert.ok(social)
  const many = Array.from({ length: 40 }, (_, i) => `https://www.reddit.com/r/redditdev/comments/${(1_000_000 + i).toString(36)}/post_${i}/`)
  const r = await lane(() => ({ posts: [] }), { today: '2014-09-20', results: many })
  assert.equal(r.calls.length, social.MAX_SOCIAL_READS)
})

test('#2591: a scan stopped during the lane makes no further reads', async () => {
  assert.ok(social)
  const calls: Call[] = []
  let checks = 0
  const many = Array.from({ length: 6 }, (_, i) => `https://www.reddit.com/r/redditdev/comments/${(1_000_000 + i).toString(36)}/post_${i}/`)
  await assert.rejects(social.findSocialPosts(ctx, {
    search: async () => many.map(page), ask: async () => ({ posts: [] }), publish: () => {},
    progress: () => { if (++checks > 1) throw new Error('scan stopped') }, get: platforms(calls), today: new Date('2014-09-20'),
  }), /scan stopped/)
  assert.equal(calls.length, 1)
})

// The search itself (lib/search/hermes-search.ts): the switch decides whether Reddit and X are searched and read at all.
const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true }
async function search() {
  const queries: string[] = [], calls: Call[] = [], saved: { evidence_url: string; signal_date: string | null }[] = []
  const read = platforms(calls)
  const real = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.hostname === 'www.reddit.com' || u.hostname === 'publish.x.com') return read(input, init)
    if (u.pathname === '/health') return Response.json(contract)
    const b = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') {
      queries.push(...b.queries)
      return Response.json(Object.fromEntries(b.queries.map((q: string) => [q, q.startsWith('site:reddit.com ') ? [{ url: REDDIT_POST, title: '[PRAW] HTTPS enabled PRAW testing needed', snippet: '' }] : q.startsWith('site:x.com ') ? [{ url: X_POST, title: 'GitHub Status on X', snippet: '' }] : []])))
    }
    assert.equal(u.hostname, 'hermes.fixture.test', 'no other service')
    if (b.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({ seller_category: 'software testing', buyer_kind: 'individuals', buyer_types: ['library maintainer'], buyer_contacts: [], location: '', search_queries: [], request_queries: ['need testers for my python library'] }) })
    if (b.response_kind === 'buyer_requests') return Response.json({ text: JSON.stringify(asking('person_requesting')(b.prompt)) })
    throw new Error('unexpected question ' + b.response_kind)
  }
  mock.timers.enable({ apis: ['Date'], now: new Date('2014-09-20T12:00:00Z') })
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'Python library maintainers who need testers', offer: ctx.offer }, { apiKey: 'fixture', readPage: async () => null, onLeadVerified: l => { saved.push(l) } }))
    return { r, queries, calls, saved }
  } finally { mock.timers.reset(); globalThis.fetch = real }
}

test('#2591: a search with the switch unset never searches or reads Reddit or X', async () => {
  delete process.env.DAZL_SOCIAL_SIGNALS
  const { queries, calls, saved } = await search()
  assert.ok(queries.length > 0, 'the public-request search ran')
  assert.equal(queries.filter(q => /^site:(?:reddit|x)\.com /.test(q)).length, 0)
  assert.equal(calls.length, 0)
  assert.equal(saved.length, 0)
})

test('#2591: a search with DAZL_SOCIAL_SIGNALS=1 saves the Reddit request with its link and date', async () => {
  process.env.DAZL_SOCIAL_SIGNALS = '1'
  try {
    const { r, queries, calls, saved } = await search()
    assert.ok(queries.includes('site:reddit.com need testers for my python library'))
    assert.ok(calls.every(c => c.method === 'GET'))
    assert.deepEqual(saved.map(l => [l.evidence_url, l.signal_date]), [[REDDIT_POST, '2014-09-17']])
    assert.deepEqual(r.leads.map(l => l.evidence_url), [REDDIT_POST])
  } finally { delete process.env.DAZL_SOCIAL_SIGNALS }
})
