// #2124 (a paying person's search died mid-run with 0 leads): the buyer gateway was force-killed twice during maintenance, and the first
// refused connection ended the step and the search. A restarted gateway is waited for and the step asked again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT, GATEWAY, gatewayEnv, scanOf, withEnv, world, type Scan } from './helpers/search-budget-world.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { withChatgptTest } from '../lib/llm/chatgpt-test.ts'
import { runWithScanSpend, scanCapConfig } from '../lib/scan/spend-cap.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { claimKeyedJob, requeueInFlightForShutdown, runJob, trackInFlight } = await import('../lib/scan/runner.ts')

// What Node's fetch throws when nothing listens on the port.
const refused = (address = '127.0.0.1') => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ECONNREFUSED ${address}:8901`), { code: 'ECONNREFUSED', syscall: 'connect' }) })
const reset = () => Object.assign(new TypeError('terminated'), { cause: Object.assign(new Error('socket reset after dispatch'), { code: 'ECONNRESET' }) })
const connectAggregate = (second: Error = refused().cause) => new TypeError('fetch failed', { cause: Object.assign(new AggregateError([refused('::1').cause, second]), { code: 'ECONNREFUSED' }) })

type Fault = 'aggregate' | 'mixed-aggregate' | 'shutdown' | 'body-reset' | 'mark-failure'
async function run(victim: string, healthMisses: number, handover = false, fault?: Fault) {
  const previous = globalThis.fetch
  let down = false, misses = 0, killed = 0
  const w = world({ companies: 4, onModel: call => {
    if (call.kind !== 'buyer_research_turn' || call.company !== victim || down || killed !== 0) return
    killed++
    down = true
    if (fault === 'body-reset') {
      let sent = false
      return new Response(new ReadableStream({
        pull(controller) {
          if (sent) controller.error(reset())
          else {
            sent = true
            controller.enqueue(new TextEncoder().encode('{"model":'))
          }
        },
      }), { headers: { 'Content-Type': 'application/json' } })
    }
    if (fault === 'aggregate') throw connectAggregate()
    if (fault === 'mixed-aggregate') throw connectAggregate(reset().cause)
    throw fault ? reset() : refused()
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
    assert.equal(init?.redirect, 'error', 'a non-dispatch result applies to one direct request')
    const response = await w.fetch(input, init)
    return response.ok && !handover ? Response.json({ ...await response.json(), model: 'chatgpt-codex' }) : response
  }
  try {
    return await withEnv({
      DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1', DAZL_BUYER_QUALIFY: '0',
      DAZL_CHATGPT_TEST_USERS: 'acct-ordinary', SITECRAWL_ENABLED: '0',
      DAZL_GATEWAY_OUTAGE_WAIT_MS: '2000', DAZL_GATEWAY_OUTAGE_POLL_MS: '20',
    }, async () => {
      const scan: Scan = await scanOf(w, 'acct-ordinary', fault === 'mark-failure' ? db => {
        db.exec(`CREATE TEMP TRIGGER reject_lost_receipt_write BEFORE UPDATE OF reason ON scan_spend_calls
          WHEN NEW.reason = 'maybe_billed' BEGIN SELECT RAISE(ABORT, 'ledger write rejected'); END;`)
      } : undefined)
      if (fault === 'shutdown' || fault === 'body-reset' || fault === 'mark-failure') {
        const { runHermesDiscovery } = await import('../lib/search/hermes-search.ts')
        const ctx = { db: sqliteDb(scan.db), jobId: scan.id, tenantId: scan.job.user_id, attempt: scan.job.attempts, cap: scanCapConfig({}), accountLimits: null }
        const untrack = trackInFlight(scan.job)
        try {
          const first = await withChatgptTest(ctx.tenantId, () => runWithScanSpend(ctx, () =>
            runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, { apiKey: 'fixture-only', maxUsd: 1, readPage: w.readPage })))
          assert.equal(first.failure?.message, 'accounting_uncertain')
          const handedBack = requeueInFlightForShutdown(scan.db)
          return { result: null, scan, w, killed, handedBack }
        } finally { untrack() }
      }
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

test('#2726: a mixed-plan aggregate of pre-connect refusals retries at zero initial charge', async () => {
  const victim = 'Buyer 2 Offices'
  const { result, scan, w, killed } = await run(victim, 3, true, 'aggregate')
  try {
    assert.equal(killed, 1)
    assert.equal(result, 'done')
    assert.deepEqual(scan.leads().map(l => l.company), w.companies)
    assert.equal(w.calls.filter(call => call.kind === 'buyer_research_turn' && call.company === victim).length, 2)
    const rows = scan.calls()
    assert.equal(rows.length, w.calls.length)
    assert.ok(rows.every(row => row.status === 'settled' && row.actual_usd === 0))
  } finally { scan.db.close() }
})

test('#2726 a mixed aggregate with a reset leaves the charge unknown and stops paid work', async () => {
  const victim = 'Buyer 2 Offices'
  const { scan, w, killed } = await run(victim, 0, true, 'mixed-aggregate')
  try {
    assert.equal(killed, 1)
    const first = w.calls.findIndex(call => call.kind === 'buyer_research_turn' && call.company === victim)
    assert.equal(first, w.calls.length - 1, 'the lost call must be the last dispatch')
    assert.equal(scan.row().error, 'accounting_uncertain')
    const unresolved = scan.calls().filter(row => row.status === 'reserved')
    assert.equal(unresolved.length, 1)
    assert.equal(unresolved[0].reason, 'maybe_billed')
    assert.equal(unresolved[0].actual_usd, null)
    assert.ok(unresolved[0].reserve_usd > 0)
  } finally { scan.db.close() }
})

test('#2726 a worker cannot hand back a scan after a mixed-plan reset left a charge unknown', async () => {
  const { scan, killed, handedBack } = await run('Buyer 2 Offices', 0, true, 'shutdown')
  try {
    assert.equal(killed, 1)
    assert.equal(handedBack, 0)
    assert.equal(scan.row().error, 'accounting_uncertain')
    assert.equal(claimKeyedJob(scan.db, scan.id), null)
  } finally { scan.db.close() }
})

for (const [fault, reason] of [['body-reset', 'maybe_billed'], ['mark-failure', null]] as const) {
  test(`#2726 council: hand-back cannot requeue a lost receipt after ${fault}`, async () => {
    const victim = 'Buyer 2 Offices'
    const { scan, w, killed, handedBack } = await run(victim, 0, true, fault)
    try {
      assert.equal(killed, 1)
      assert.equal(w.calls.at(-1)?.company, victim)
      assert.equal(w.calls.filter(call => call.kind === 'buyer_research_turn' && call.company === victim).length, 1)
      assert.equal(handedBack, 0)
      assert.equal(scan.row().error, 'accounting_uncertain')
      assert.equal(claimKeyedJob(scan.db, scan.id), null)
      const unresolved = scan.calls().filter(row => row.actual_usd === null)
      assert.deepEqual(unresolved.map(row => [row.status, row.reason]), [['reserved', reason]])
      assert.ok(unresolved[0].reserve_usd > 0)
    } finally { scan.db.close() }
  })
}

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
