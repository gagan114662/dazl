import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'
import { CONTRACT, GATEWAY, SEARCH, gatewayEnv } from './helpers/search-budget-world.ts'

gatewayEnv()
process.env.DAZL_BUYER_QUALIFY = '0'
process.env.DAZL_SEARCH_QUERIES = '3'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

type SearchRow = { url: string; title: string; snippet: string }
const { postings } = JSON.parse(readFileSync(new URL('./fixtures/1201-alertmedia-greenhouse.json', import.meta.url), 'utf8')) as {
  postings: Record<string, { absolute_url: string; title: string; company_name: string; location: { name: string } }>
}
const jobs: SearchRow[] = Object.values(postings).map(post => ({
  url: post.absolute_url,
  title: `${post.title.trim()} @ ${post.company_name}`,
  snippet: post.location.name,
}))
const announcement = {
  url: 'https://www.alertmedia.com/news/alertmedia-acquires-pyrra-technologies/',
  title: 'AlertMedia Acquires Pyrra Technologies',
  snippet: 'AlertMedia Acquires Pyrra Technologies',
}
const indexed = [
  { url: 'https://www.alertmedia.com/about/', title: 'About AlertMedia' },
  { url: 'https://www.alertmedia.com/contact/', title: 'Contact AlertMedia' },
  { url: 'https://www.alertmedia.com/about/news/', title: 'AlertMedia News' },
  { url: 'https://www.alertmedia.com/news-type/press-releases/', title: 'AlertMedia Press Releases' },
  { url: 'https://www.alertmedia.com/news-type/in-the-news/', title: 'AlertMedia in the News' },
  { url: 'https://www.alertmedia.com/contact/?pyrra=true', title: 'Contact AlertMedia about Pyrra' },
].map(row => ({ ...row, snippet: row.title }))
const answer = (body: unknown) => Response.json({ text: JSON.stringify(body) })

test('#2699 prioritizes the named employer and acquisition subject in the existing sort, not the board', async t => {
  const company = Object.values(postings)[0].company_name
  const batches: (SearchRow & { seed_role?: string })[][] = []
  const researched: string[] = []
  const saved: { company: string; proof: string; date: string | null; email: string | null }[] = []
  let sourceBatches = 0
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.origin === SEARCH && init?.method !== 'POST') return new Response('')
    if (url.origin === new URL(GATEWAY).origin && url.pathname === '/health') return Response.json(CONTRACT)
    const body = JSON.parse(String(init?.body))
    if (url.origin === SEARCH) {
      if (++sourceBatches > 1) return Response.json({})
      return Response.json({ [body.queries[0]]: [...indexed, ...jobs, announcement] })
    }
    assert.equal(url.href, GATEWAY)
    switch (body.response_kind) {
      case 'buyer_company_plan': return answer({
        seller_category: 'sales training', buyer_types: ['software companies'], buyer_contacts: ['Head of sales'],
        location: 'Austin, Texas', search_queries: ['software companies expanding in Austin'],
        signal_kinds: { hiring: 'hiring', company_event: 'made an acquisition', new_leader: null, pain_post: null },
      })
      case 'buyer_venues': return answer({ venues: [] })
      case 'buyer_candidates': {
        const batch = JSON.parse(body.prompt.split('\nEVIDENCE: ')[1]) as typeof batches[number]
        batches.push(batch)
        const found = batch.find(row => row.url === jobs[0].url)
        return answer({ candidates: found ? [
          { company: 'Greenhouse', evidence_url: found.url, signal: 'Hosts the job listing', buyer_fit: true, is_competitor: false, competitive_relation: 'unknown' },
          { company, evidence_url: found.url, signal: found.title, buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' },
        ] : [] })
      }
      case 'buyer_research_turn': {
        const buyer = JSON.parse(body.prompt.split('\nBUYER: ')[1].split('\nSOURCES READ')[0])
        researched.push(buyer.company)
        return answer({ action: 'finish', record: { status: 'not_publicly_found', competitive_relation: 'unknown' } })
      }
      default: assert.fail(`Unexpected gateway question: ${body.response_kind}`)
    }
  })
  const query = 'Software companies in Austin, Texas that made an acquisition and are hiring'
  const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query, offer: 'Sales training' }, {
    apiKey: 'fixture', readPage: async () => null, onLeadVerified: lead => {
      saved.push({ company: lead.company, proof: lead.proof, date: lead.date, email: lead.email })
    },
  }))
  assert.equal(result.stop, 'end_turn', result.note ?? '')
  assert.deepEqual(batches[0].slice(0, 2).map(row => [row.url, row.seed_role]), [
    [jobs[0].url, 'employer'], [announcement.url, 'event_subject'],
  ])
  assert.deepEqual(batches.flat().map(row => row.url).sort(), [...indexed, ...jobs, announcement].map(row => row.url).sort(), 'no source is removed, duplicated, or sorted twice')
  assert.equal(batches.length, 2, 'seed sources use the existing sort calls')
  assert.equal(sourceBatches, 1, 'seeding makes no additional source call')
  assert.deepEqual([...new Set(researched)], [company])
  assert.equal(result.sorting?.cut.not_end_buyer, 1)
  assert.deepEqual(saved, [{ company, proof: 'unseen', date: null, email: null }], 'an unread seed remains unverified and has no date or contact')
})
