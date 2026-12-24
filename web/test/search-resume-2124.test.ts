// #2124: a dazl.ai search whose research service stopped answering ended there as failed (research_interrupted), with the companies
// it had confirmed so far or none at all. The search now takes its research up again once, after a pause, for the companies it has
// not confirmed, and finishes. The outage is the gateway's own answer for a plan that could not answer a research turn
// (ops/hermes_buyer_gateway.py: 502 completion_unavailable), on the operator's plan route the production searches run on.
import test from 'node:test'
import assert from 'node:assert/strict'
import { GATEWAY, CONTRACT, gatewayEnv, scanOf, withEnv, world, type Scan, type WorldOptions } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { cancelJob } = await import('../lib/scan/store.ts')
const { readCompanyList } = await import('../lib/scan/company-list-store.ts')
const { sqliteDb } = await import('../lib/db/client.ts')
const unavailable = () => Response.json({ error: 'completion_unavailable' }, { status: 502 })
const PAUSE_MS = 60

// The company list (lib/search/company-base.ts) the way the search service answers it: kinds of business, a place, then the list.
// Its companies have no website of their own, so the research works through the web's companies as before. Each later answer
// lists one company fewer, as a later round's list leaves out the companies already found.
const TREE = 'services_and_business(property_management)'
const PLACE = { boundingbox: ['43.36', '43.55', '-79.82', '-79.63'], address: { country_code: 'ca' }, geojson: { type: 'Polygon', coordinates: [[[-79.8, 43.4], [-79.65, 43.4], [-79.65, 43.5], [-79.8, 43.4]]] } }
const kinds = () => Response.json({ text: JSON.stringify({ buyer_categories: ['property_management'], seller_categories: [], independent_only: false, places: ['Oakville, Ontario, Canada'] }),
  model: 'claude-sonnet-4-6', usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })

async function run(opts: Partial<WorldOptions>, onScan?: (scan: Scan) => void) {
  const previous = globalThis.fetch
  const w = world({ companies: 6, ...opts, onModel: call => call.kind === 'buyer_company_kinds' ? kinds() : opts.onModel?.(call) })
  // When each model request arrived, by its place among them (ModelCall.n).
  const at: number[] = []
  let lists = 0
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({ ...CONTRACT, codex_test: true, company_kinds: 'v1' })
    if (u.hostname === 'nominatim.openstreetmap.org') return Response.json([PLACE])
    if (u.pathname === '/companies/categories') return Response.json({ release: '2026-12-16.0', tree: TREE })
    if (u.pathname === '/companies') {
      const total = 3 - ++lists
      return Response.json({ id: '0123456789abcdef01234567', release: '2026-12-16.0', total, kept: total, with_website: 0, with_email: 0, rows: [] })
    }
    if (String(input) !== GATEWAY) return w.fetch(input, init)
    at.push(Date.now())
    const response = await w.fetch(input, init)
    if (!response.ok) return response
    return Response.json({ ...await response.json(), model: 'chatgpt-codex' })
  }
  try {
    return await withEnv({
      DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1', DAZL_BUYER_QUALIFY: '1',
      DAZL_CHATGPT_TEST_USERS: 'acct-ordinary', SITECRAWL_ENABLED: '0', DAZL_RESEARCH_RESUME_MS: String(PAUSE_MS),
    }, async () => {
      const scan = await scanOf(w)
      onScan?.(scan)
      const result = await runJob(scan.db, scan.job, scan.deps)
      return { result, scan, w, at, lists }
    })
  } finally { globalThis.fetch = previous }
}
const researched = (w: ReturnType<typeof world>) => w.calls.filter(c => c.kind === 'buyer_research_turn').map(c => c.company)

for (const [stopsAt, confirmedBefore] of [['Buyer 0 Offices', 0], ['Buyer 2 Offices', 2]] as const) {
  test(`#2124 research that stops after ${confirmedBefore} confirmed companies is taken up again and the search finishes with every company`, async () => {
    const { result, scan, w, at, lists } = await run({ onModel: call => { if (call.company === stopsAt && call.turn === 1) return unavailable() } })
    assert.equal(result, 'done')
    assert.equal(scan.row().error, null)
    assert.notEqual(scan.report().stop?.code, 'research_interrupted')
    assert.deepEqual(scan.leads().map(l => l.company), w.companies)
    assert.ok(scan.leads().every(l => l.review_reason === null))
    assert.equal(scan.report().discover?.shown, 6)
    // Each company is researched once; the one whose turn the service could not answer once more, in the second round.
    const i = w.companies.indexOf(stopsAt)
    assert.deepEqual(researched(w), [...w.companies.slice(0, i + 1), ...w.companies.slice(i)])
    // The second round starts only after the pause.
    const failed = w.calls.find(c => c.company === stopsAt)!.n
    assert.ok(at[failed] - at[failed - 1] >= PAUSE_MS, `next request ${at[failed] - at[failed - 1]} ms after the outage`)
    // The second round works through the company list as the first did; the list on screen stays the first round's.
    assert.equal(lists, 2)
    assert.equal((await readCompanyList(sqliteDb(scan.db), scan.job.user_id, scan.id))?.list?.total, 2)
    // Both rounds' requests are in the ledger, each settled once, and in the report, less the one the service did not answer.
    assert.equal(scan.calls().length, w.calls.length)
    assert.equal(scan.report().discover?.requests, w.calls.length - 1)
    assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
  })
}

test('#2124 research that stops again in the second round ends the search as before, with the companies of both rounds', async () => {
  const stops = ['Buyer 2 Offices', 'Buyer 4 Offices']
  const { result, scan, w } = await run({ onModel: call => { if (stops.includes(call.company ?? '') && call.turn === 1) return unavailable() } })
  assert.equal(result, 'failed')
  assert.equal(scan.row().error, 'research_interrupted')
  assert.equal(scan.report().stop?.code, 'research_interrupted')
  assert.deepEqual(scan.leads().map(l => l.company), w.companies.slice(0, 4))
  assert.equal(scan.report().discover?.shown, 4)
  assert.deepEqual(researched(w), [0, 1, 2, 2, 3, 4].map(i => w.companies[i]), 'one resume, never a third round')
  assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0))
})

test('#2124 a search its owner stops during the pause is not taken up again', async t => {
  let observed!: Scan
  // The first round has ended (it logs its interruption) and the pause begins: the owner presses Stop.
  t.mock.method(console, 'info', (entry: unknown) => {
    if (typeof entry === 'string' && entry.includes('"buyer_discovery_interrupted"')) cancelJob(observed.db, observed.job.user_id, observed.id)
  })
  const { result, scan, w } = await run({ onModel: call => { if (call.company === 'Buyer 2 Offices') return unavailable() } }, active => { observed = active })
  assert.equal(result, 'failed')
  assert.equal(scan.row().error, 'stopped_early')
  assert.equal(w.calls.at(-1)?.company, 'Buyer 2 Offices', 'no request after the one the service did not answer')
  assert.deepEqual(scan.leads().map(l => l.company), w.companies.slice(0, 2))
})
