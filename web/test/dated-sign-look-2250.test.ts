// #2250: production 2026-12-22 showed 127 of the last 135 leads undated, most proved by a sentence saying what the company does. The
// research published such a buyer as soon as its contact was verified; nothing looked for a dated sign of it. A new customer's first
// search on production (2026-12-23, release c4afed8e) then showed 0 of 23 leads dated: all 40 companies it researched came from the
// business list, with no web search, and each was shown on a sentence from its own site saying what it does. The company's blog post
// below is a public page as dazl's reader read it (fixtures/lead-dates-2250, names, ids and links replaced); the requests are made up.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { CheckedLead } from '../lib/discover/check.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
import { discoveredLead } from '../lib/scan/runner.ts'
import { researchBrief } from '../lib/scan/brief-parts.ts'
import { datedSignQueries, researchBuyer, restPeopleLookup } from '../lib/search/buyer-research-agent.ts'
import type { SitePost } from '../lib/search/own-site-posts.ts'
import { parseFeed } from '../lib/sources/rss.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

type Rec = { url: string; title: string; company: string; blocks: string[]; text: string }
const rec = (name: string): Rec => JSON.parse(readFileSync(new URL(`./fixtures/lead-dates-2250/${name}`, import.meta.url), 'utf8')) as Rec
const seen = (r: Rec): SeenPage => ({ url: r.url, title: r.title, page_age: null, text: r.text, structured: r.blocks })

// The kind of business and the place, with a sign the person reviewed that the request plan does not read as any condition.
const listedBrief = researchBrief('Construction software companies in Toronto', { signals: ['New business registration filed with the provincial registry'], exclude: [] })

test('#2250 the dated-sign search asks for the kind of sign the request names first', () => {
  const now = new Date('2026-12-22T00:00:00Z')
  const first = (brief: string) => datedSignQueries('Fieldcrew', 'Toronto, ON', brief, now)[0]
  assert.match(first('Accounting firms in Calgary that are hiring in the past 90 days'), /hiring/)
  assert.match(first('Companies that raised a Series A in the last 60 days'), /funding/)
  assert.match(first('Companies that recently announced opening a new office or facility in the past 90 days'), /open office/)
  assert.match(first('Companies that won a contract in the past 90 days'), /contract/)
  assert.doesNotMatch(first('Companies that won a contract in the past 90 days'), /launch/)
  // A sign the person reviewed that the request plan reads as no condition leaves the general order, hiring first.
  assert.match(first(listedBrief), /hiring/)
  for (const brief of ['Austin marketing agencies', 'Companies that raised a Series A in the last 60 days']) {
    const queries = datedSignQueries('Fieldcrew', 'Toronto, ON', brief, now)
    assert.equal(queries.length, 2)
    assert.ok(queries.every(q => q.startsWith('"Fieldcrew" ')))
  }
})

// A buyer proved by a sentence about what it does, with its founder's address verified on its team page: the research ends, and the
// one dated-sign look finds the company's own funding announcement. The model only picks the sentence; the check decides.
const blog = rec('funding-blog.json')
const home = 'https://www.fieldcrew.example/', team = 'https://www.fieldcrew.example/meet-the-team'
const about = 'Today, Fieldcrew powers payroll , compliance , and workforce management for specialty contractors - replacing spreadsheets, paper time cards, and fragmented systems with a single platform built specifically for construction teams.'
const announced = "I'm proud to announce Fieldcrew's $10M Series A led by Harbor Point Capital, with continued support from Keystone Ventures and Northgate Labs, and a new partnership with Meridian Properties."
// A buyer the discovery loop found and showed on its proof sentence.
const shown = (kind?: CheckedLead['event_kind']): CheckedLead => ({ company: 'Fieldcrew', domain: null, person: null, title: null, email: null, signal: about,
  why: 'Runs payroll for contractors.', evidence_url: home, proof: 'listed', confidence: 'medium', ...(kind ? { event_kind: kind } : {}) }) as CheckedLead
// A company as the business list hands it to the research (hermes-search listedLead): its name and its website's home page, nothing proven.
const listed = (): CheckedLead => ({ company: 'Fieldcrew', domain: null, signal: '', signal_date: null, evidence_url: home, evidence_quote: null,
  person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null, confidence: 'medium', why: '',
  proof: 'unseen', proof_read_by: null, quote_on_page: false, signal_seen: false, claim_lacks: [], date_on_page: false, page_age: null, date: null, date_source: null })
// found: what the dated-sign search returns (by default the page itself, named in its title and snippet); posts: what the company's own
// website's feed lists, or the error its read fails with (by default none is asked for).
async function research(t: TestContext, pick: Record<string, unknown> | null, page: Rec = blog,
  { now = '2026-12-21T12:00:00Z', proof = { url: home, quote: about }, domain = 'fieldcrew.example', kind, brief = 'Construction software companies in Toronto', refuse, seed = shown(kind), found, posts }: { now?: string; proof?: { url: string; quote: string }; domain?: string | null; kind?: CheckedLead['event_kind']; brief?: string; refuse?: Error; seed?: CheckedLead; found?: SeenPage[]; posts?: SitePost[] | Error } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) })
  const record = { domain, evidence_url: proof.url, evidence_quote: proof.quote, signal: proof.quote, signal_date: null, person: 'Dana Ruiz',
    title: 'Founder & CEO', person_source_url: team, email: domain ? 'dana.ruiz@fieldcrew.example' : null, email_source_url: domain ? team : null, competitive_relation: 'end_buyer',
    why: 'Runs payroll for contractors.', status: 'complete' }
  const searched: string[][] = [], asked: string[] = [], published: CheckedLead[] = [], budget: unknown[] = [], reads: string[] = [], sites: string[] = []
  const lead = await researchBuyer(seed, { location: 'Toronto, ON', offer: 'Payroll outsourcing', roles: ['Founder'], brief }, {
    initialEvidence: [{ url: home, title: 'Fieldcrew', text: about, page_age: null },
      { url: team, title: 'Meet the team | Fieldcrew', text: 'Meet the team. Dana Ruiz Founder & CEO dana.ruiz@fieldcrew.example', page_age: null },
      ...(proof.url === blog.url ? [seen(blog)] : [])],
    ask: async () => ({ action: 'finish', record }),
    fitCheck: async prompt => {
      if (!prompt.includes('\nREQUEST: ')) return null
      asked.push(prompt)
      if (refuse) throw refuse
      return { action: 'finish', queries: null, url: null, domain: null, record: pick }
    },
    search: async queries => {
      searched.push(queries)
      return found ?? [{ url: page.url, title: page.title, search_title: page.title, search_snippet: 'Fieldcrew raises $10M in Series A funding', text: null, page_age: null }]
    },
    read: async url => { reads.push(url); return url === page.url ? seen(page) : null },
    ...(posts ? { sitePosts: async (site: string) => { sites.push(site); if (posts instanceof Error) throw posts; return posts } } : {}),
    mx: async () => false,
    publish: l => { published.push(l) },
    outOfBudget: e => { budget.push(e); return e instanceof SpendRefused },
  })
  assert.deepEqual(published, [lead])
  return { lead, searched, asked, budget, reads, sites }
}

// The check's own read of each page is refused (403), as busy sites do: what the reader read is what the check has.
test.beforeEach(t => {
  assert.ok('mock' in t)
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }))
})

test('#2250 an undated buyer takes its own dated sign and keeps its verified contact', async t => {
  // The request names no particular sign, so the company's dated funding announcement is one. The discovery loop labelled the undated
  // proof an expansion and gave it a second page for the same claim; neither passes to the funding sentence that replaces it.
  const seed = { ...shown('expansion'), alternate_evidence: { url: 'https://www.fieldcrew.example/about', quote: about, date: null } }
  const { lead, searched, asked } = await research(t, { signal: announced, evidence_quote: announced, evidence_url: blog.url, signal_date: null }, blog, { kind: 'expansion', seed })
  assert.equal(searched.length, 1)
  assert.equal(asked.length, 1)
  assert.ok(asked[0].includes(announced), 'the model is shown the sentence that names the company')
  assert.deepEqual([lead.evidence_url, lead.evidence_quote, lead.date, lead.date_on_page, lead.proof], [blog.url, announced, '2026-03-25', true, 'confirmed'])
  assert.deepEqual([lead.person, lead.title, lead.email, lead.email_source_url, lead.why],
    ['Dana Ruiz', 'Founder & CEO', 'dana.ruiz@fieldcrew.example', team, 'Runs payroll for contractors.'])
  assert.equal(discoveredLead(lead, Date.now()).date_status, 'verified')
  assert.deepEqual([lead.event_kind, discoveredLead(lead, Date.now()).signal_kind, lead.alternate_evidence], [undefined, undefined, undefined])
})

test('#2250 a company from the business list, shown on what its own site says it does, takes the dated sign it published', async t => {
  const { lead, searched, asked } = await research(t, { signal: announced, evidence_quote: announced, evidence_url: blog.url, signal_date: null }, blog,
    { seed: listed(), brief: listedBrief })
  assert.equal(searched.length, 1, 'one search for a dated sign of this company')
  assert.equal(asked.length, 1, 'one question to pick its sentence')
  assert.deepEqual([lead.evidence_url, lead.evidence_quote, lead.date, lead.date_on_page, lead.proof], [blog.url, announced, '2026-03-25', true, 'confirmed'])
  const stored = discoveredLead(lead, Date.now())
  assert.deepEqual([stored.event_date, stored.date_status], ['2026-03-25', 'verified'])
})

test('#2250 a dated replacement must prove the requested event and its requested window', async t => {
  const funding = (days: number) => `Companies that raised a Series A in the last ${days} days`
  const wrong = 'On December 15, 2026, Fieldcrew opened a new office in Toronto.'
  const wrongPage = { ...blog, title: 'Fieldcrew opens a new office', blocks: [], text: `${blog.text} ${wrong}` }
  const other = await research(t, { signal: wrong, evidence_quote: wrong, evidence_url: wrongPage.url, signal_date: '2026-12-15' }, wrongPage, { brief: funding(365) })
  assert.deepEqual([other.asked.length, other.lead.evidence_url, other.lead.date], [1, home, null], 'a launch cannot replace requested funding')
  t.mock.timers.reset()
  // A raise the request's own rules read as completed, on the company's post dated 2026-03-25: inside a year, outside 90 days.
  const raised = 'Fieldcrew announced its $10M Series A led by Harbor Point Capital.'
  const page = { ...blog, text: `${blog.text} ${raised}` }
  const pick = { signal: raised, evidence_quote: raised, evidence_url: blog.url, signal_date: null }
  const old = await research(t, pick, page, { brief: funding(90) })
  assert.deepEqual([old.asked.length, old.lead.evidence_url, old.lead.date], [1, home, null], 'a funding event outside the requested window cannot replace the proof')
  t.mock.timers.reset()
  const recent = await research(t, pick, page, { brief: funding(365) })
  assert.deepEqual([recent.lead.evidence_url, recent.lead.evidence_quote, recent.lead.date], [blog.url, raised, '2026-03-25'])
  t.mock.timers.reset()
  // The person said to skip companies that raised money: the company's own funding post never becomes its proof.
  const skip = researchBrief('Construction software companies in Toronto', { signals: [], exclude: ['companies that recently raised funding'] })
  const skipped = await research(t, pick, page, { brief: skip })
  assert.deepEqual([skipped.asked.length, skipped.lead.evidence_url, skipped.lead.date], [1, home, null])
})

test('#2250 with no dated sign, one the page does not print, or one printed without a day, the lead stays on its undated proof', async t => {
  const invented = 'Fieldcrew opened a new office in Toronto on December 1, 2026.'
  // The same announcement reprinted with neither its byline day nor its markup: the sentence is proved, its day is not.
  const undated = { ...blog, blocks: [], text: blog.text.replace('Mar 25, 2026 ', '') }
  const cases: [Record<string, unknown> | null, Rec][] = [[null, blog], [{ signal: invented, evidence_quote: invented, evidence_url: blog.url, signal_date: '2026-12-01' }, blog],
    [{ signal: announced, evidence_quote: announced, evidence_url: blog.url, signal_date: null }, undated]]
  for (const [pick, page] of cases) {
    const { lead, asked } = await research(t, pick, page)
    assert.equal(asked.length, 1)
    assert.deepEqual([lead.evidence_url, lead.evidence_quote, lead.date, lead.date_on_page], [home, about, null, false])
    assert.deepEqual([lead.person, lead.email], ['Dana Ruiz', 'dana.ruiz@fieldcrew.example'])
    t.mock.timers.reset()
  }
})

test('#2250 a dated sign on another website that does not name the buyer\'s site is not taken as this buyer\'s', async t => {
  // Another organisation can carry the same name; this page gives nothing that ties it to this one.
  // A line elsewhere on the page that names the place searched does not tie it either, and neither does a longer host that contains
  // the buyer's: a namesake's own site printing its address, or a page naming another company's site.
  const elsewhere = { ...blog, url: 'https://news.example/fieldcrew-raises-a-10m-series-a' }
  const namesake = { ...blog, url: 'https://fieldcrew.example.au/blog/fieldcrew-raises-a-10m-series-a', text: `${blog.text} © Fieldcrew Pty Ltd. fieldcrew.example.au` }
  for (const page of [elsewhere, { ...elsewhere, text: `${elsewhere.text} More news: Toronto startup Lumen opens a second office.` }, namesake,
    { ...elsewhere, text: `${elsewhere.text} Visit getfieldcrew.example for more.` }]) {
    const { lead, searched, asked } = await research(t, { signal: announced, evidence_quote: announced, evidence_url: page.url, signal_date: null }, page)
    assert.equal(searched.length, 1)
    assert.equal(asked.length, 0, page.url)
    assert.deepEqual([lead.evidence_url, lead.date], [home, null])
    t.mock.timers.reset()
  }
  // The same announcement on a news page that names the buyer's own site is tied to it, and dated by its own markup.
  const tied = { ...elsewhere, blocks: blog.blocks.map(block => block.split(blog.url).join(elsewhere.url)), text: `${elsewhere.text} Learn more at fieldcrew.example.` }
  const taken = await research(t, { signal: announced, evidence_quote: announced, evidence_url: tied.url, signal_date: null }, tied)
  assert.deepEqual([taken.asked.length, taken.lead.evidence_url, taken.lead.date], [1, tied.url, '2026-03-25'])
})

test('#2250 a buyer with no website takes a dated sign only from a sentence that names the place searched', async t => {
  const url = 'https://news.example/fieldcrew-raises-a-10m-series-a'
  const placed = 'Toronto-based Fieldcrew announced its $10M Series A led by Harbor Point Capital on March 25, 2026.'
  const page = { ...blog, url, blocks: blog.blocks.map(block => block.split(blog.url).join(url)), text: `${blog.text} ${placed}` }
  const unplaced = await research(t, { signal: announced, evidence_quote: announced, evidence_url: url, signal_date: null }, page, { domain: null })
  assert.deepEqual([unplaced.asked.length, unplaced.lead.evidence_url, unplaced.lead.date], [1, home, null])
  t.mock.timers.reset()
  const named = await research(t, { signal: placed, evidence_quote: placed, evidence_url: url, signal_date: null }, page, { domain: null })
  assert.deepEqual([named.lead.evidence_url, named.lead.evidence_quote, named.lead.date], [url, placed, '2026-03-25'])
  t.mock.timers.reset()
  // The model's two sentences name the place, but the check keeps only the dated one, which does not: the stored proof decides.
  const where = 'Fieldcrew is based in Toronto.', raised = 'Fieldcrew announced its $10M Series A led by Harbor Point Capital on March 25, 2026.'
  const split = { ...page, text: `${blog.text} ${where} ${raised}` }
  const narrowed = await research(t, { signal: `${where} ${raised}`, evidence_quote: `${where} ${raised}`, evidence_url: url, signal_date: '2026-03-25' }, split, { domain: null })
  assert.deepEqual([narrowed.asked.length, narrowed.lead.evidence_url, narrowed.lead.date], [1, home, null])
})

test('#2250 a spending-limit refusal of the dated-sign question reaches the search budget, and the lead stays on its proof', async t => {
  const refusal = new SpendRefused('over_limit')
  const { lead, asked, budget } = await research(t, null, blog, { refuse: refusal })
  assert.deepEqual([asked.length, budget, lead.evidence_url, lead.date], [1, [refusal], home, null])
})

test('#2250 the dated-sign look is not spent on a dated proof, a resting search source, or a sign older than the limit', async t => {
  const dated = await research(t, null, blog, { proof: { url: blog.url, quote: announced } })
  assert.deepEqual([dated.searched.length, dated.lead.date], [0, '2026-03-25'])
  t.mock.timers.reset()
  restPeopleLookup(Date.parse('2026-12-21T12:00:00Z'))
  try {
    const resting = await research(t, { signal: announced, evidence_quote: announced, evidence_url: blog.url, signal_date: null })
    assert.deepEqual([resting.searched.length, resting.lead.date], [0, null])
  } finally { restPeopleLookup(0, 0) }
  t.mock.timers.reset()
  // Read more than a year after the announcement: the sign is proved, its day is stale, and the lead keeps its own proof.
  const late = await research(t, { signal: announced, evidence_quote: announced, evidence_url: blog.url, signal_date: null }, blog, { now: '2027-06-01T12:00:00Z' })
  assert.equal(late.asked.length, 1)
  assert.deepEqual([late.lead.evidence_url, late.lead.date, late.lead.reason_stale], [home, null, undefined])
})

// A buyer the dated-sign search finds nothing for, whose own website's feed lists its announcement (fixtures/lead-dates-2250/own-feed.json:
// the company's home page, feed and the post it lists first, as dazl read them on 2026-12-24, names, ids and links replaced).
const own = JSON.parse(readFileSync(new URL('./fixtures/lead-dates-2250/own-feed.json', import.meta.url), 'utf8')) as { feed: string; post: Rec }
const listedPosts: SitePost[] = parseFeed(own.feed).map(({ url, title, date }) => ({ url, title, date }))
const headline = 'Fieldcrew Acquires Plotline–a WordPress Design AI Agent'
const headlinePick = { signal: headline, evidence_quote: headline, evidence_url: own.post.url, signal_date: null }

test('#2250 a buyer the search finds no dated sign for takes the announcement its own website\'s feed lists, dated by the post itself', async t => {
  const { lead, asked, reads, sites } = await research(t, headlinePick, own.post, { found: [], posts: listedPosts })
  assert.deepEqual(sites, ['fieldcrew.example'])
  // The feed lists four posts from the last year; only the one whose title names the company is read.
  assert.deepEqual(reads.filter(u => u.includes('/2026/')), [own.post.url])
  assert.equal(asked.length, 1)
  assert.ok(asked[0].includes(headline), 'the model is shown the post\'s sentence that names the company')
  assert.deepEqual([lead.evidence_url, lead.evidence_quote, lead.date, lead.date_on_page, lead.proof], [own.post.url, headline, '2026-12-02', true, 'confirmed'])
  assert.deepEqual([lead.person, lead.email, lead.why], ['Dana Ruiz', 'dana.ruiz@fieldcrew.example', 'Runs payroll for contractors.'])
  assert.equal(discoveredLead(lead, Date.now()).date_status, 'verified')
})

test('#2250 the day a feed gives a post never dates the sign: a post page that states no day leaves the lead undated', async t => {
  // The same post reprinted with neither its markup nor its byline day; the feed still lists it on 2026-12-02.
  const bare = { ...own.post, blocks: [], text: own.post.text.replace('December 2, 2026 ', '') }
  const { lead, asked } = await research(t, headlinePick, bare, { found: [], posts: listedPosts })
  assert.equal(asked.length, 1)
  assert.deepEqual([lead.evidence_url, lead.evidence_quote, lead.date, lead.date_on_page], [home, about, null, false])
})

test('#2250 a post the feed lists from more than a year ago is not read, and a buyer without a website asks for no feed', async t => {
  const late = await research(t, headlinePick, own.post, { found: [], posts: listedPosts, now: '2027-12-10T12:00:00Z' })
  assert.deepEqual([late.reads.filter(u => u.includes('/2026/')), late.asked.length, late.lead.date], [[], 0, null])
  t.mock.timers.reset()
  const nowhere = await research(t, headlinePick, own.post, { found: [], posts: listedPosts, domain: null })
  assert.deepEqual([nowhere.sites, nowhere.asked.length, nowhere.lead.date], [[], 0, null])
})

test('#2250 a feed that cannot be read leaves the search\'s dated sign to replace the proof', async t => {
  const { lead, sites } = await research(t, { signal: announced, evidence_quote: announced, evidence_url: blog.url, signal_date: null }, blog,
    { posts: new Error('the website did not answer') })
  assert.deepEqual([sites, lead.evidence_url, lead.date], [['fieldcrew.example'], blog.url, '2026-03-25'])
})

// A replay of the look on production's saved undated leads (2026-12-24, counts only): for buyers with a website, 93 of the 116 pages the
// look chose were on other websites and none of them gave a dated sentence this buyer could take; 20 of the 27 buyers whose own website
// the search also returned had an own page further down the results that the look never read.
const hit = (url: string, title: string, snippet: string): SeenPage => ({ url, title, search_title: title, search_snippet: snippet, text: null, page_age: null })
const listings = [1, 2, 3].map(n => hit(`https://directory${n}.example/listing/fieldcrew-toronto`, 'Fieldcrew - Toronto, ON', 'Fieldcrew reviews, hours and phone number'))
const ownPost = hit(blog.url, blog.title, 'Fieldcrew raises $10M in Series A funding')
const announcedPick = { signal: announced, evidence_quote: announced, evidence_url: blog.url, signal_date: null }

test('#2250 the dated-sign look reads the buyer\'s own pages before other websites\' pages that name it', async t => {
  // A namesake's longer host that contains the buyer's is another website: it keeps its place in the search's order.
  const namesake = hit('https://fieldcrew.example.au/blog/fieldcrew-raises-a-10m-series-a', 'Fieldcrew raises $10M', 'Fieldcrew raises $10M in Series A funding')
  const found = [namesake, ...listings, ownPost]
  const { lead, reads, asked } = await research(t, announcedPick, blog, { found })
  assert.deepEqual(reads.filter(u => found.some(h => h.url === u)), [blog.url, namesake.url, listings[0].url],
    'its own page first, then other websites in the order the search gave them, three reads in all')
  assert.equal(asked.length, 1)
  assert.deepEqual([lead.evidence_url, lead.evidence_quote, lead.date, lead.date_on_page], [blog.url, announced, '2026-03-25', true])
})

test('#2250 the dated-sign look does not spend a read on the proof page written another way', async t => {
  // The proof is the buyer's home page with www; the search returns the same page without it, and with a trailing path slash.
  const again = [hit('https://fieldcrew.example/', 'Fieldcrew', 'Fieldcrew payroll for specialty contractors'), hit('https://www.fieldcrew.example', 'Fieldcrew', 'Fieldcrew payroll')]
  const { lead, reads } = await research(t, announcedPick, blog, { found: [...again, listings[0], ownPost] })
  assert.deepEqual(reads.filter(u => [...again, listings[0], ownPost].some(h => h.url === u)), [blog.url, listings[0].url])
  assert.deepEqual([lead.evidence_url, lead.date], [blog.url, '2026-03-25'])
})
