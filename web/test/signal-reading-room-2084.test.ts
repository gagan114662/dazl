// #2084: an optional signal reading must preserve the search budget available before it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { costing, GATEWAY, gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
import { recordedSignalWords } from './helpers/recorded-signal-2084.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')

// The subscription's recorded answer to a reading of recordedSignalWords. Its English wordings are what the grammar reads itself,
// so a search with them as its signals is the same search with nothing to read.
const recordedReading = readFileSync(new URL('./fixtures/signal-model-2084/reading.json', import.meta.url), 'utf8')
const grammarSignals = JSON.parse(recordedReading) as string[]
const TRIAL = { DAZL_TRIAL_ANTHROPIC_KEY: 'sk-ant-fixture-operator', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '5', DAZL_TRIAL_GLOBAL_DAILY_USD: '10', DAZL_SCAN_CAP_CAD: '18.75' }
const ANTHROPIC = 'https://api.anthropic.com/v1/messages'
type Path = 'subscription' | 'built-in'
// recorded: the reading is answered; lost: it was sent and no answer came back, so it may have been billed.
type Answer = 'recorded' | 'lost' | 'missing-usage' | 'refusal'

interface Trial {
  outcome: string; error: string | null; budget: unknown
  readings: string[]          // the prompts of the readings that were sent
  after: string[]             // every request sent after the first reading
  unexpected: string[]        // requests the built-in finder's transport should never have seen
  researched: number          // subscription search: companies researched
  searches: (number | undefined)[]; guidance: (string | undefined)[]; reviewed: (string[] | undefined)[]   // built-in finder: what each pass was given
  plans: string[]             // subscription search: the planner's prompts
  ledger: { kind: string; status: string }[]
}

async function trialSearch(path: Path, reserveUsd: string, signals: string[], answer: Answer = 'recorded', extraEnv: Record<string, string> = {}): Promise<Trial> {
  const w = world({ companies: 30, usage: call => call.kind === 'buyer_research_turn' ? costing(0.03) : costing(0.003) })
  const t: Trial = { outcome: '', error: null, budget: undefined, readings: [], after: [], unexpected: [], researched: 0, searches: [], guidance: [], reviewed: [], plans: [], ledger: [] }
  const lost = () => Promise.reject(new TypeError('fetch failed'))
  const gateway = (async (input, init) => {
    const url = new URL(String(input))
    if (t.readings.length) t.after.push(url.host + url.pathname)
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { prompt?: string; response_kind?: string } : null
    // The search's own questions all name their kind; a plain completion through the link is the reading.
    if (url.href === GATEWAY && body && body.response_kind === undefined) {
      t.readings.push(String(body.prompt))
      if (answer === 'lost') return lost()
      return Response.json({ text: recordedReading, model: 'claude-sonnet-4-6', ...(answer === 'missing-usage' ? {} : { usage: { ...costing(0.003), cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } }), ...(answer === 'refusal' ? { stop_reason: 'refusal' } : {}) })
    }
    if (body?.response_kind === 'buyer_company_plan') t.plans.push(String(body.prompt))
    return w.fetch(input, init)
  }) as typeof fetch
  const api = (async (input, init) => {
    const url = new URL(String(input))
    if (t.readings.length) t.after.push(url.host + url.pathname)
    if (url.href !== ANTHROPIC) { t.unexpected.push(url.href); return new Response(null, { status: 404 }) }
    t.readings.push(String((JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0].content))
    if (answer === 'lost') return lost()
    return Response.json({ id: 'msg_fixture', type: 'message', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: recordedReading }], stop_reason: answer === 'refusal' ? 'refusal' : 'end_turn', ...(answer === 'missing-usage' ? {} : { usage: costing(0.003) }) })
  }) as typeof fetch
  const real = globalThis.fetch
  if (path === 'subscription') globalThis.fetch = gateway
  try {
    await withEnv({ ...TRIAL, DAZL_TRIAL_SCAN_RESERVE_USD: reserveUsd, DAZL_HERMES_SEARCH: path === 'subscription' ? '1' : '0', DAZL_SEARCH_RESEARCH_PARALLEL: '1', ...extraEnv }, async () => {
      const scan = await scanOf(w, 'acct-free', (db, id) => {
        db.prepare("UPDATE scan_jobs SET funded_by = 'trial', icp = ?, icp_inferred = 4 WHERE id = ?")
          .run(JSON.stringify({ summary: 'Confirmed audience', signals, exclude: ['Suppliers'] }), id)
      })
      try {
        t.outcome = await runJob(scan.db, scan.job, path === 'subscription' ? { ...scan.deps } : {
          ...scan.deps, fetchImpl: api, enrichImpl: null,
          discoverImpl: async input => {
            t.searches.push(input.maxSearches); t.guidance.push(input.signalGuidance); t.reviewed.push(input.reviewedSignals)
            return { leads: [], seen: [], model: 'fixture', note: null, stop: 'end_turn',
              usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 } }
          },
        })
        t.error = scan.row().error
        t.budget = scan.report().discover?.budget
        t.ledger = scan.calls().map(c => ({ kind: c.kind, status: c.status }))
      } finally { scan.db.close() }
    })
  } finally { globalThis.fetch = real }
  t.researched = w.calls.filter(c => c.kind === 'buyer_research_turn').length
  return t
}

// The reserves the docs (US$0.75) and the trial settings (US$0.30) record are the least room of the trial budget and of the
// smallest budget: a search with nothing to read gets exactly that budget, so the reading has no room and is not sent.
for (const path of ['subscription', 'built-in'] as const) {
  for (const [reserve, budget, maxSearches] of [['0.30', 'smallest', 5], ['0.75', 'small', 10], ['1.50', 'full', undefined]] as const) {
    test(`#2084: a free trial at US$${reserve} on the ${path} search keeps its ${budget} budget and sends no reading`, async () => {
      const plain = await trialSearch(path, reserve, grammarSignals)
      const unread = await trialSearch(path, reserve, recordedSignalWords)
      assert.deepEqual([plain.outcome, plain.error, plain.budget, plain.readings.length], ['done', null, budget, 0], 'the search with nothing to read')
      assert.deepEqual([unread.outcome, unread.error, unread.budget], ['done', null, budget])
      assert.deepEqual(unread.readings, [], 'the reading did not fit above the budget, so nothing was sent')
      if (path === 'built-in') {
        assert.deepEqual(unread.unexpected, [])
        assert.equal(unread.searches[0], maxSearches)
        assert.deepEqual(unread.searches, plain.searches)
        // the reviewed wording still goes to the search as written, with no interpretation beside it
        assert.deepEqual(unread.reviewed[0], recordedSignalWords)
        assert.equal(unread.guidance[0], undefined)
      } else {
        assert.ok(plain.researched > 0)
        assert.equal(unread.researched, plain.researched, 'the same companies were paid for')
        assert.ok(unread.plans[0].includes('REVIEWED SIGNALS TO LOOK FOR: ' + JSON.stringify(recordedSignalWords)))
        assert.ok(!unread.plans[0].includes('"interpretation"'))
      }
    })
  }
}

test('#2084: account headroom reserved for a built-in search is not spent on an optional reading', async () => {
  const env = { DAZL_OWNER_DAY_MAX_USD: '1.50' }
  const plain = await trialSearch('built-in', '5', grammarSignals, 'recorded', env)
  const unread = await trialSearch('built-in', '5', recordedSignalWords, 'recorded', env)
  assert.deepEqual([plain.outcome, plain.error], ['done', null])
  assert.ok(plain.searches.length > 0)
  assert.deepEqual([unread.outcome, unread.error, unread.readings.length], ['done', null, 0])
  assert.deepEqual(unread.searches, plain.searches)
  assert.deepEqual(unread.reviewed[0], recordedSignalWords)
})

test('#2084: a multilingual reading leaves room for the counted-token guard margin', async () => {
  const unread = await trialSearch('subscription', '0.7852', recordedSignalWords)
  assert.deepEqual([unread.outcome, unread.error, unread.budget, unread.readings.length], ['done', null, 'small', 0])
})

// With room above its budget's least, the reading is sent once and its interpretation reaches the search, and the budget stays.
for (const path of ['subscription', 'built-in'] as const) {
  test(`#2084: a free trial at US$1.00 on the ${path} search still gets the interpretation and keeps its budget`, async () => {
    const plain = await trialSearch(path, '1.00', grammarSignals)
    const unread = await trialSearch(path, '1.00', recordedSignalWords)
    assert.deepEqual([unread.outcome, unread.error, unread.budget], ['done', null, 'small'])
    assert.equal(unread.budget, plain.budget)
    assert.equal(unread.readings.length, 1)
    for (const wording of recordedSignalWords) assert.ok(unread.readings[0].includes(wording), 'the reading is about the reviewed wording')
    if (path === 'built-in') {
      assert.deepEqual(unread.searches, plain.searches)
      assert.equal(unread.searches[0], 10)
      assert.ok(unread.guidance[0]?.includes('"interpretation":"Opening a new location"'))
      assert.deepEqual(unread.reviewed[0], recordedSignalWords)
    } else {
      assert.ok(unread.plans[0].includes('"interpretation":"Opening a new location"'))
    }
  })
}

for (const path of ['subscription', 'built-in'] as const) {
  for (const [answer, error] of [['missing-usage', 'accounting_uncertain'], ['refusal', 'provider_rejected']] as const) {
    test(`#2084: a ${path} reading with ${answer} stops before paid discovery`, async () => {
      const t = await trialSearch(path, '1.00', recordedSignalWords, answer)
      assert.deepEqual([t.outcome, t.error, t.readings.length], ['failed', error, 1])
      assert.deepEqual(t.after, [])
      assert.deepEqual([t.researched, t.searches.length, t.plans.length], [0, 0, 0])
    })
  }
}

// A reading that was sent and never answered may have been billed: the trial ends as uncertain and nothing more is sent.
for (const path of ['subscription', 'built-in'] as const) {
  test(`#2084: a free trial whose reading on the ${path} search may have been billed sends nothing after it`, async () => {
    const t = await trialSearch(path, '1.00', recordedSignalWords, 'lost')
    assert.deepEqual([t.outcome, t.error], ['failed', 'accounting_uncertain'])
    assert.equal(t.readings.length, 1)
    assert.deepEqual(t.after, [])
    assert.deepEqual([t.researched, t.searches.length, t.plans.length], [0, 0, 0])
    assert.deepEqual(t.ledger, [{ kind: 'llm.anthropic', status: 'reserved' }], 'the reading stays reserved on the ledger, as maybe billed')
  })
}
