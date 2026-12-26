// #2124 (a paying person's search died mid-run with 0 leads): the buyer gateway was force-killed twice during maintenance, and the first
// refused connection ended the step and the search. A restarted gateway is waited for and the step asked again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT, GATEWAY, gatewayEnv, scanOf, withEnv, world, type Scan, type WorldOptions } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')

// What Node's fetch throws when nothing listens on the port.
const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8901'), { code: 'ECONNREFUSED' }) })

// The gateway dies while the question of `victim` is open, and answers /health again after `healthMisses` more refused probes
// (Infinity: it never returns). The mixed route can answer on either subscription.
async function run(victim: string, healthMisses: number, handover = false, opts: Partial<WorldOptions> = {}) {
  const previous = globalThis.fetch
  let down = false, misses = 0, killed = 0
  const w = world({ companies: 4, ...opts, onModel: call => {
    if (call.kind === 'buyer_research_turn' && call.company === victim && !down && killed === 0) { killed++; down = true; throw refused() }
  } })
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') {
      if (down && misses++ >= healthMisses) down = false
      if (down) throw refused()
      return Response.json({ ...CONTRACT, codex_test: true, plan_handover: handover })
    }
    if (String(input) !== GATEWAY) return w.fetch(input, init)
    if (down) throw refused()
    const response = await w.fetch(input, init)
    return response.ok && !handover ? Response.json({ ...await response.json(), model: 'chatgpt-codex' }) : response
  }
  try {
    return await withEnv({
      DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1', DAZL_BUYER_QUALIFY: '0',
      DAZL_CHATGPT_TEST_USERS: 'acct-ordinary', SITECRAWL_ENABLED: '0',
      DAZL_GATEWAY_OUTAGE_WAIT_MS: '2000', DAZL_GATEWAY_OUTAGE_POLL_MS: '20',
    }, async () => {
      const scan: Scan = await scanOf(w)
      const result = await runJob(scan.db, scan.job, scan.deps)
      return { result, scan, w, killed }
    })
  } finally { globalThis.fetch = previous }
}

test('a gateway killed while a company is being researched is waited for, and the search finishes with every company', async () => {
  const { result, scan, w, killed } = await run('Buyer 2 Offices', 3)
  assert.equal(killed, 1)
  assert.equal(result, 'done')
  assert.equal(scan.row().error, null)
  assert.deepEqual(scan.leads().map(l => l.company), w.companies)
  // The lost question (counted by the fixture before it dropped) and the one asked again each have their own ledger row, and none is left reserved or uncertain.
  const rows = scan.calls()
  assert.equal(rows.length, w.calls.length)
  assert.ok(rows.every(c => c.status === 'settled'))
})

test('#2726: a restarted mixed-plan gateway retries with a new hold and keeps the lost hold', async () => {
  const victim = 'Buyer 2 Offices'
  const { result, scan, w, killed } = await run(victim, 3, true)
  assert.equal(killed, 1)
  assert.equal(result, 'done')
  assert.deepEqual(scan.leads().map(l => l.company), w.companies)
  assert.equal(w.calls.filter(call => call.kind === 'buyer_research_turn' && call.company === victim).length, 2)
  const rows = scan.calls()
  assert.equal(rows.length, w.calls.length)
  const kept = rows.filter(row => row.status === 'kept')
  assert.equal(kept.length, 1)
  assert.equal(kept[0].actual_usd, null)
  assert.ok(kept[0].reserve_usd > 0)
  assert.ok(rows.filter(row => row.status !== 'kept').every(row => row.status === 'settled' && row.actual_usd === 0))
})

test('a gateway that stays down past the allowance ends the research as before: the companies already checked are kept, the rest are not claimed', async () => {
  const { scan, w } = await run('Buyer 2 Offices', Infinity)
  assert.deepEqual(scan.leads().map(l => l.company), w.companies.slice(0, 2))
  assert.equal(w.calls.filter(c => c.kind === 'buyer_research_turn' && c.company === 'Buyer 2 Offices').length, 1, 'the step is not asked again while the gateway is down')
})

const { waitForGateway, connectionLost } = await import('../lib/llm/gateway-outage.ts')

test('questions asked together share one wait, and it ends as soon as /health answers', async () => {
  const previous = globalThis.fetch
  let probes = 0
  globalThis.fetch = async () => { if (++probes < 3) throw refused(); return Response.json(CONTRACT) }
  try {
    await withEnv({ DAZL_GATEWAY_OUTAGE_WAIT_MS: '2000', DAZL_GATEWAY_OUTAGE_POLL_MS: '10' }, async () => {
      const search = {}, url = new URL('/health', GATEWAY)
      assert.deepEqual(await Promise.all([1, 2, 3].map(() => waitForGateway(search, url, {}))), [true, true, true])
      assert.equal(probes, 3, 'three questions, one set of probes')
    })
  } finally { globalThis.fetch = previous }
})

test('a refused or reset connection is a restart; a caller abort and a plain error are not', () => {
  assert.equal(connectionLost(refused()), true)
  assert.equal(connectionLost(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), true)
  assert.equal(connectionLost(new Error('model_response_invalid')), false)
  const ended = AbortSignal.abort()
  assert.equal(connectionLost(refused(), ended), false)
})
