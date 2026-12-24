// #2607: two owner searches on staging (2026-12-23) ran on the operator's own plans, where research was held to two companies at a
// time although staging sets five. One listed 192 companies within a few seconds and then proved about one lead a minute. Research
// follows the operator's setting on every route, and each search says how fast its research went and what a proven lead cost.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { costing, gatewayEnv, withEnv, world } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runHermesDiscovery, GATEWAY_SLOTS } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const { withChatgptTest, CODEX_MODEL } = await import('../lib/llm/chatgpt-test.ts')
const { isShown } = await import('../lib/discover/check.ts')

const input = { query: 'bakery Oakville', offer: 'Office bakery catering' }
// The research turns the six companies of the staging search of 192 took, in the order they were researched.
const STAGING_TURNS = [2, 5, 10, 6, 4, 2]
const COMPANIES = 12

type Pace = { parallel: number; researched: number; proven: number; research_ms: number; leads_per_minute: number; usd: number; usd_per_proven: number | null }
// Runs one search and returns it with the research pace line it logged.
async function paced<T>(run: () => Promise<T>): Promise<{ result: T; pace: Pace[] }> {
  const { info, warn } = console, pace: Pace[] = []
  console.info = (line: unknown) => { const row = typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) : null; if (row?.type === 'buyer_research_pace') pace.push(row) }
  console.warn = () => {}
  try { return { result: await run(), pace } } finally { Object.assign(console, { info, warn }) }
}

test('on the operator\'s own plans a search researches as many companies at once as the operator set', async () => {
  const real = globalThis.fetch
  const order: string[] = []
  // Each research question is held until five are open together, so the peak shows how many companies research takes on at once.
  // A search that never opens five would wait for ever: after twenty seconds they are let go and it fails on the peak below.
  let open = 0, peak = 0, release!: () => void
  const together = new Promise<void>(resolve => { release = resolve })
  const fallback = setTimeout(() => release(), 20_000)
  const w = world({ companies: COMPANIES, flatPlan: true, onModel: async call => {
    if (call.kind !== 'buyer_research_turn' || !call.company) return
    if (!order.includes(call.company)) order.push(call.company)
    open++; peak = Math.max(peak, open)
    if (open >= 5) release()
    try { await together } finally { open-- }
    const turns = STAGING_TURNS[order.indexOf(call.company) % STAGING_TURNS.length]
    if (call.turn < turns) return Response.json({ text: JSON.stringify({ action: 'search', queries: [`${call.company} team ${call.turn}`] }), model: CODEX_MODEL })
  } })
  globalThis.fetch = w.fetch
  try {
    const { result: r, pace } = await paced(() => withEnv({ DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_RESEARCH_PARALLEL: '5' }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage })))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(peak, 5, `${peak} companies were researched at once`)
    assert.equal(order.length, COMPANIES, 'every company found was researched')
    for (const [i, company] of order.entries()) assert.equal(w.calls.filter(c => c.company === company).length, STAGING_TURNS[i % STAGING_TURNS.length], `${company} was researched to its end`)
    assert.equal(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).length, COMPANIES, 'every company researched is a proven lead')
    assert.equal(pace.length, 1, 'one pace line')
    assert.deepEqual([pace[0].parallel, pace[0].researched, pace[0].proven, pace[0].usd, pace[0].usd_per_proven], [5, COMPANIES, COMPANIES, 0, 0])
  } finally { clearTimeout(fallback); globalThis.fetch = real }
})

test('a priced search reports what each proven lead cost', async () => {
  const real = globalThis.fetch
  // Every answer costs US$0.003, so a proven lead costs the search's answers until its research ended, shared among the leads.
  // Each answer takes 5 ms: twelve companies four at a time take at least three rounds of research, 15 ms.
  const w = world({ companies: COMPANIES, usage: () => costing(0.003), holdMs: 5 })
  globalThis.fetch = w.fetch
  try {
    const { result: r, pace } = await paced(() => withEnv({ DAZL_SEARCH_RESEARCH_PARALLEL: '4' }, () =>
      runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(pace.length, 1, 'one pace line')
    // The closing same-place question is asked after research has ended.
    const answered = w.calls.filter(c => c.kind !== 'buyer_same_places').length
    const usd = Math.round(answered * 0.003 * 10000) / 10000
    assert.deepEqual([pace[0].parallel, pace[0].researched, pace[0].proven, pace[0].usd, pace[0].usd_per_proven], [4, COMPANIES, COMPANIES, usd, Math.round(usd / COMPANIES * 10000) / 10000])
    assert.ok(pace[0].research_ms >= 15, `${pace[0].research_ms} ms of research`)
    assert.equal(pace[0].leads_per_minute, Math.round(COMPANIES * 60000 / pace[0].research_ms * 100) / 100, 'leads per minute of research')
  } finally { globalThis.fetch = real }
})

test('a search the person stops still reports the pace of the research it finished', async () => {
  const real = globalThis.fetch
  const stop = new AbortController()
  // The person is shown a lead when it is published; a lead's contact can be published again on top of its proof.
  const shown = new Set<string>()
  const w = world({ companies: COMPANIES, holdMs: 5 })
  globalThis.fetch = w.fetch
  try {
    const { result: r, pace } = await paced(() => withEnv({ DAZL_SEARCH_RESEARCH_PARALLEL: '2' }, () =>
      runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage, signal: stop.signal,
        onLeadVerified: lead => { if (lead.proof === 'confirmed' && isShown(lead)) shown.add(lead.company); if (shown.size === 3) stop.abort(new Error('scan_stopped')) } }))))
    assert.equal(r.stop, 'error', 'the search ended where it was stopped')
    assert.equal(pace.length, 1, 'one pace line')
    assert.equal(pace[0].parallel, 2)
    assert.equal(pace[0].proven, shown.size, 'each lead the person was shown is counted as proven')
    assert.ok(shown.size >= 3 && pace[0].researched < COMPANIES, JSON.stringify(pace[0]))
  } finally { globalThis.fetch = real }
})

// #2607: searches that overlap share the gateway, which answers eight questions at once, lets eight more wait and turns away any
// past that (ops/hermes_buyer_gateway.py); a research question turned away loses its company once the gateway stays full. Three
// searches researching six companies each asked it for eighteen answers together.
test('three searches started together never ask the gateway for more answers than it runs at once, and every company of each is a lead', async () => {
  const real = globalThis.fetch
  const running = Number(/^\s*concurrency = (\d+)$/m.exec(readFileSync(new URL('../../ops/hermes_buyer_gateway.py', import.meta.url), 'utf8'))![1])
  assert.equal(GATEWAY_SLOTS, running, 'the search server keeps to the slots the gateway runs')
  // The gateway's admission, each answer taking 20 ms: the most questions it held at once, running or waiting for one of the
  // running slots (busy), and those it turned away.
  let admitted = 0, busy = 0, peak = 0, turnedAway = 0
  const slots: (() => void)[] = []
  const w = world({ companies: COMPANIES, flatPlan: true })
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.hostname !== 'hermes.fixture.test' || u.pathname === '/health') return w.fetch(input as string, init)
    if (admitted >= running * 2) { turnedAway++; return Response.json({ error: 'gateway_refused' }, { status: 429 }) }
    admitted++; peak = Math.max(peak, admitted)
    if (busy >= running) await new Promise<void>(resolve => slots.push(resolve)); else busy++
    try { await new Promise(resolve => setTimeout(resolve, 20)); return await w.fetch(input as string, init) } finally {
      admitted--
      const next = slots.shift()
      if (next) next(); else busy--
    }
  }) as typeof fetch
  try {
    const searches = await paced(() => withEnv({ DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_RESEARCH_PARALLEL: '6' }, () => withChatgptTest('private', () =>
      Promise.all([1, 2, 3].map(() => runWithoutAccountSpend('test', () => runHermesDiscovery(input, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage })))))))
    assert.equal(turnedAway, 0, 'no question was turned away')
    assert.equal(peak, GATEWAY_SLOTS, `${peak} questions were at the gateway at once`)
    for (const r of searches.result) {
      assert.equal(r.stop, 'end_turn', r.note ?? '')
      assert.equal(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).length, COMPANIES, 'every company of the search is a proven lead')
    }
    assert.deepEqual(searches.pace.map(p => [p.parallel, p.researched, p.proven]), [1, 2, 3].map(() => [6, COMPANIES, COMPANIES]))
  } finally { globalThis.fetch = real }
})
