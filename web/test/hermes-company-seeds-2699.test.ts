import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test, { type TestContext } from 'node:test'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'
import { CONTRACT, GATEWAY, SEARCH, gatewayEnv } from './helpers/search-budget-world.ts'

gatewayEnv()
process.env.DAZL_BUYER_QUALIFY = '0'
process.env.DAZL_SEARCH_QUERIES = '3'
const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')

type SearchRow = { url: string; title: string; snippet: string }
type SortRow = SearchRow & { seed_role?: string; fetched_title?: string }
const { postings } = JSON.parse(readFileSync(new URL('./fixtures/1201-alertmedia-greenhouse.json', import.meta.url), 'utf8')) as {
  postings: Record<string, { absolute_url: string; title: string; company_name: string; first_published: string; location: { name: string } }>
}
const [firstJob, datedJob] = Object.values(postings)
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
].map(row => ({ ...row, snippet: row.title }))
const answer = (body: unknown) => Response.json({ text: JSON.stringify(body) })
const candidate = (row: SortRow, company: string, competitive_relation: 'end_buyer' | 'unknown', signal: string) => ({
  company, evidence_url: row.url, signal, buyer_fit: true, is_competitor: false, competitive_relation,
})

async function replay(t: TestContext, input: { query: string; location: string; sourceQuery: string; rows: SearchRow[] },
  sort: (row: SortRow) => ReturnType<typeof candidate>[], readPage?: Parameters<typeof runHermesDiscovery>[1]['readPage']) {
  const batches: SortRow[][] = []
  const researched: string[] = []
  const saved: { company: string; proof: string; date: string | null; email: string | null }[] = []
  let sourceBatches = 0
  t.mock.method(globalThis, 'fetch', async (address: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(address))
    if (url.origin === SEARCH && init?.method !== 'POST') return new Response('')
    if (url.origin === new URL(GATEWAY).origin && url.pathname === '/health') return Response.json(CONTRACT)
    const body = JSON.parse(String(init?.body))
    if (url.origin === SEARCH) {
      if (++sourceBatches > 1) return Response.json({})
      return Response.json({ [body.queries[0]]: input.rows })
    }
    assert.equal(url.href, GATEWAY)
    switch (body.response_kind) {
      case 'buyer_company_plan': return answer({
        seller_category: 'sales training', buyer_types: ['software companies'], buyer_contacts: ['Head of sales'],
        location: input.location, search_queries: [input.sourceQuery],
      })
      case 'buyer_venues': return answer({ venues: [] })
      case 'buyer_candidates': {
        const [instructions, evidence] = body.prompt.split('\nEVIDENCE: ')
        const batch = JSON.parse(evidence) as SortRow[]
        batches.push(batch)
        const asksForSubjects = /Start with companies explicitly named on seeded rows:.*actual employer or company undergoing the event, not the recruiter, board, publisher/i.test(instructions)
        return answer({ candidates: asksForSubjects ? batch.flatMap(sort) : [] })
      }
      case 'buyer_research_turn': {
        const buyer = JSON.parse(body.prompt.split('\nBUYER: ')[1].split('\nSOURCES READ')[0])
        researched.push(buyer.company)
        return answer({ action: 'finish', record: { status: 'not_publicly_found', competitive_relation: 'unknown' } })
      }
      default: assert.fail(`Unexpected gateway question: ${body.response_kind}`)
    }
  })
  const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: input.query, offer: 'Sales training' }, {
    apiKey: 'fixture', readPage: readPage ?? (async () => null), onLeadVerified: lead => {
      saved.push({ company: lead.company, proof: lead.proof, date: lead.date, email: lead.email })
    },
  }))
  assert.equal(result.stop, 'end_turn', result.note ?? '')
  return { batches, researched, saved, sourceBatches, result }
}

test('#2699 keeps the matching dated vacancy in its slot and researches the employer named by the fetched title, not the board', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T12:00:00Z') })
  const rows = [
    { url: firstJob.absolute_url, title: firstJob.title, snippet: firstJob.location.name },
    ...indexed,
    announcement,
    { url: datedJob.absolute_url, title: datedJob.title.trim(), snippet: `${datedJob.location.name} · ${datedJob.first_published.slice(0, 10)}` },
  ]
  const reads: string[] = []
  const { batches, researched, sourceBatches, result } = await replay(t, {
    query: 'Software companies in Austin, Texas that made an acquisition and are hiring account executives', location: 'Austin, Texas',
    sourceQuery: 'Austin software acquisition account executive vacancies', rows,
  }, row => {
    if (row.seed_role !== 'employer' || row.url !== firstJob.absolute_url) return []
    const employer = row.fetched_title?.split(' @ ')[1]
    return [candidate(row, 'Greenhouse', 'unknown', 'Hosts the job listing'),
      ...(employer ? [candidate(row, employer, 'end_buyer', 'Hiring an account executive')] : [])]
  }, async url => {
    reads.push(url)
    if (url !== firstJob.absolute_url) return null
    return { url, title: `${firstJob.title} @ ${firstJob.company_name}`, page_age: null,
      text: `${firstJob.title} ${firstJob.location.name} Job posting on the Greenhouse job board.` }
  })
  assert.equal(batches[0][1].url, datedJob.absolute_url, 'the dated role keeps its slot ahead of overflow')
  assert.deepEqual(researched, [firstJob.company_name])
  assert.equal(result.sorting?.cut.not_end_buyer, 1)
  assert.deepEqual(reads.sort(), rows.map(row => row.url).sort(), 'each existing page is read once')
  assert.deepEqual(batches.flat().map(row => row.url).sort(), rows.map(row => row.url).sort(), 'each page reaches the sorter once')
  assert.equal(batches.length, 2, 'seeds use the existing sort calls')
  assert.equal(sourceBatches, 1, 'seeding makes no additional source call')
})

test('#2699 ranks the requested funding stage from a snippet first and researches the subject rather than its publisher', async t => {
  const seriesB = {
    url: 'https://www.velocityincubator.com/news/float-announces-70m-series-b-round-led-by-growth-equity-at-goldman-sachs-alternatives',
    title: 'Float announces $70M Series B round led by Growth Equity at Goldman Sachs Alternatives',
    snippet: 'Float announces $70M Series B round',
  }
  const seriesA = {
    url: 'https://www.prnewswire.com/news-releases/terminal-raises-20-million-to-scale-market-leading-telematics-integration-technology-for-fortune-500-companies-across-insurance-fleet-management-and-logistics-302837250.html',
    title: 'Terminal Raises $20 Million to Scale Market-Leading Telematics Integration Technology',
    snippet: 'Terminal today announced it closed $20 million in Series A financing',
  }
  const rows = [...indexed, seriesB, announcement, seriesA]
  const { batches, researched, saved, result } = await replay(t, {
    query: 'Software companies in Toronto that raised a Series A', location: 'Toronto, Canada',
    sourceQuery: 'Toronto Series A software investment announcements', rows,
  }, row => row.seed_role === 'event_subject' && row.url === seriesA.url ? [
    candidate(row, 'PR Newswire', 'unknown', 'Publishes the funding announcement'),
    candidate(row, 'Terminal', 'end_buyer', row.snippet),
  ] : [])
  assert.deepEqual(batches[0].filter(row => row.seed_role === 'event_subject').map(row => row.url),
    [seriesA.url, seriesB.url, announcement.url], 'the requested stage goes first without discarding the other events')
  assert.deepEqual(researched, ['Terminal'])
  assert.equal(result.sorting?.cut.not_end_buyer, 1)
  assert.deepEqual(saved, [{ company: 'Terminal', proof: 'unseen', date: null, email: null }], 'an unread seed remains unverified and has no date or contact')
})
