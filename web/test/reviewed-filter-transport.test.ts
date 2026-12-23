import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reviewedCriteria } from '../lib/scan/brief-parts.ts'
import { ProviderError } from '../lib/llm/provider.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
import { recordedSignalWords, signalProviders } from './helpers/recorded-signal-2084.ts'
gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')

const filters = { signals: recordedSignalWords, exclude: ['Suppliers', 'Founders in another country'] }

test('only a confirmed one-off audience carries filters to query-only providers', () => {
  for (const source of [undefined, null, 0, 1, 2, 3]) assert.equal(reviewedCriteria(source, null, filters), '')
  assert.equal(reviewedCriteria(4, 'watch', filters), '')
  assert.equal(reviewedCriteria(4, null, null), '')
  assert.equal(reviewedCriteria(4, null, { signals: [], exclude: [] }), '')
  assert.equal(reviewedCriteria(4, null, { signals: ['a\nb'], exclude: [] }), '\nREVIEWED SIGNALS TO LOOK FOR: ["a\\nb"]')
})

test('the planner receives the confirmed filters as data and the location stays in the positive query', async () => {
  const original = globalThis.fetch
  const w = world({ companies: 1 })
  const plans: string[] = []
  globalThis.fetch = async (url, init) => {
    if (typeof init?.body === 'string' && init.body.startsWith('{')) {
      const input = JSON.parse(init.body)
      if (input.response_kind === 'buyer_company_plan') plans.push(input.prompt)
    }
    return w.fetch(url, init)
  }
  try {
    await withEnv({ DAZL_HERMES_SEARCH: '1' }, async () => {
      const s = await scanOf(w, 'reviewed-filters', (db, id) => {
        const icp = JSON.stringify({ summary: 'Confirmed audience', ...filters })
        db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=4 WHERE id=?').run(icp, id)
      })
      try {
        assert.equal(await runJob(s.db, s.job, { ...s.deps, providers: signalProviders, leadEngine: null }), 'done')
        assert.equal(plans.length, 1)
        const lines = plans[0].split('\n')
        assert.ok(lines.includes('BRIEF: ' + JSON.stringify(s.job.query)))
        assert.ok(lines.includes('REVIEWED SIGNALS TO LOOK FOR: ' + JSON.stringify(filters.signals)))
        assert.ok(plans[0].includes('"interpretation":"Opening a new location"'))
        assert.ok(lines.includes('REVIEWED EXCLUSIONS (never target these buyers or locations): ' + JSON.stringify(filters.exclude)))
      } finally { s.db.close() }
    })
  } finally { globalThis.fetch = original }
})

test('the built-in finder keeps the same audience and asks for reviewed signals alongside the saved exclusions', async () => {
  const { userMessage } = await import('../lib/discover/agent.ts')
  // A qualifying word at the very end can reverse the meaning of the exclusion.
  const exclude = ['Companies already working with one of our sales training partners or receiving individual coaching through a referral from founders in Toronto']
  assert.ok(exclude[0].length > 120 && exclude[0].length <= 160)
  const w = world({ companies: 1 })
  const s = await scanOf(w, 'reviewed-built-in', (db, id) => {
    const icp = JSON.stringify({ summary: 'Confirmed audience', ...filters, exclude })
    db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=4 WHERE id=?').run(icp, id)
  })
  const prompts: string[] = []
  try {
    await withEnv({ DAZL_HERMES_SEARCH: '0' }, async () => {
      const outcome = await runJob(s.db, s.job, {
        ...s.deps, providers: signalProviders, leadEngine: null, enrichImpl: null,
        discoverImpl: async input => {
          prompts.push(userMessage(input, '2026-12-01', 2))
          return { leads: [], seen: [], model: 'fixture', note: null, stop: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 } }
        },
      })
      assert.equal(outcome, 'done')
      assert.ok(prompts.length)
      const lines = prompts[0].split('\n')
      assert.ok(lines.includes('Find: ' + s.job.query))
      assert.ok(lines.includes('REVIEWED SIGNALS TO LOOK FOR: ' + JSON.stringify(filters.signals)))
      assert.ok(prompts[0].includes('"interpretation":"Opening a new location"'))
      assert.ok(lines.includes('Leave out: ' + exclude.join('; ')))
    })
  } finally { s.db.close() }
})

test('#2084: status distinguishes a reviewed one-off from a repeated watch', async () => {
  const account = 'reviewed-status'
  const s = await scanOf(world({ companies: 1 }), account, (db, id) => {
    db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=4 WHERE id=?').run(JSON.stringify({ summary: 'Confirmed audience', ...filters }), id)
  })
  try {
    const oneOff = await s.shown() as unknown as { outcome: { wordings: { path: string }[] } }
    assert.equal(oneOff.outcome.wordings[0].path, 'search_model')
    const overLimit = JSON.stringify({ summary: 'Confirmed audience', ...filters, signals: [...Array(8).fill(recordedSignalWords[0]), recordedSignalWords[1]] })
    s.db.prepare('UPDATE scan_jobs SET icp=? WHERE id=?').run(overLimit, s.id)
    const limited = await s.shown() as unknown as { outcome: { wordings: { text: string; path: string }[] } }
    assert.equal(limited.outcome.wordings.find(reading => reading.text === recordedSignalWords[1])?.path, 'unread')
    s.db.prepare('UPDATE scan_jobs SET icp=? WHERE id=?').run(JSON.stringify({ summary: 'Confirmed audience', ...filters }), s.id)
    s.db.prepare('INSERT INTO watches (id, user_id, query, icp, next_run_at) VALUES (?, ?, ?, ?, ?)').run('watch-2084', account, s.job.query, s.job.icp, 1)
    s.db.prepare('UPDATE scan_jobs SET watch_id=? WHERE id=?').run('watch-2084', s.id)
    const watch = await s.shown() as unknown as { outcome: { wordings: { path: string }[] } }
    assert.equal(watch.outcome.wordings[0].path, 'unread')
  } finally { s.db.close() }
})

test('#2084: unreviewed signals absent from the request do not trigger a reading', async () => {
  const w = world({ companies: 1 })
  const s = await scanOf(w, 'unreviewed-reading', (db, id) => {
    db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=1 WHERE id=?').run(JSON.stringify({ summary: 'Audience', ...filters }), id)
  })
  const provider = { ...signalProviders.anthropic, completeDetailed: async () => { throw new Error('unexpected reading') } }
  let received: string | undefined
  let discoveryCalls = 0
  try {
    await withEnv({ DAZL_HERMES_SEARCH: '0' }, async () => {
      const outcome = await runJob(s.db, s.job, {
        ...s.deps, providers: { ...signalProviders, anthropic: provider }, leadEngine: null, enrichImpl: null,
        discoverImpl: async input => {
          discoveryCalls++
          received = input.signalGuidance
          return { leads: [], seen: [], model: 'fixture', note: null, stop: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 } }
        },
      })
      assert.equal(outcome, 'done')
      assert.ok(discoveryCalls > 0)
      assert.equal(received, undefined)
    })
  } finally { s.db.close() }
})

test('#2084: a reclaimed search keeps reviewed signals without a second reading', async () => {
  const w = world({ companies: 1 })
  const s = await scanOf(w, 'reclaimed-reading', (db, id) => {
    db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=4 WHERE id=?').run(JSON.stringify({ summary: 'Confirmed audience', ...filters }), id)
  })
  s.db.prepare('UPDATE scan_jobs SET attempts=2 WHERE id=?').run(s.id)
  const provider = { ...signalProviders.anthropic, completeDetailed: async () => { throw new Error('unexpected reading') } }
  let received: string[] | undefined
  try {
    await withEnv({ DAZL_HERMES_SEARCH: '0' }, async () => {
      const outcome = await runJob(s.db, { ...s.job, attempts: 2 }, {
        ...s.deps, providers: { ...signalProviders, anthropic: provider }, leadEngine: null, enrichImpl: null,
        discoverImpl: async input => {
          received = input.reviewedSignals
          return { leads: [], seen: [], model: 'fixture', note: null, stop: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 } }
        },
      })
      assert.equal(outcome, 'done')
      assert.deepEqual(received, recordedSignalWords)
    })
  } finally { s.db.close() }
})

for (const [label, provider] of [
  ['an uncharged reading failure', { ...signalProviders.anthropic, completeDetailed: async () => { throw new ProviderError('retry', 'subscription_link_unavailable', 'none') } }],
  ['an unavailable completion', { research: signalProviders.anthropic.research }],
] as const) {
  test(`#2084: ${label} leaves the reviewed signal available to discovery`, async () => {
    const w = world({ companies: 1 })
    const s = await scanOf(w, 'reviewed-reading-unavailable', (db, id) => {
      db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=4 WHERE id=?').run(JSON.stringify({ summary: 'Confirmed audience', ...filters }), id)
    })
    let received: string[] | undefined
    try {
      await withEnv({ DAZL_HERMES_SEARCH: '0' }, async () => {
        const outcome = await runJob(s.db, s.job, {
          ...s.deps, providers: { ...signalProviders, anthropic: provider }, leadEngine: null, enrichImpl: null,
          discoverImpl: async input => {
            received = input.reviewedSignals
            return { leads: [], seen: [], model: 'fixture', note: null, stop: 'end_turn',
              usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 } }
          },
        })
        assert.equal(outcome, 'done')
        assert.deepEqual(received, recordedSignalWords)
      })
    } finally { s.db.close() }
  })
}

for (const [label, failure, error] of [
  ['an uncertain charge', new ProviderError('retry', 'subscription_link_failed', 'uncertain'), 'accounting_uncertain'],
  ['a provider rejection', new ProviderError('retry', 'subscription_link_refused', 'rejected', 429), 'provider_rate_limited'],
  ['a rejected key', new ProviderError('auth', 'key rejected', 'rejected', 401), 'key_rejected'],
  ['an uncharged rejected key', new ProviderError('auth', 'key rejected', 'none', 401), 'key_rejected'],
  ['a spend refusal', new SpendRefused('over_cap'), 'budget_stopped'],
] as const) {
  test(`#2084: ${label} stops before discovery`, async () => {
    const w = world({ companies: 1 })
    const s = await scanOf(w, 'reviewed-reading-stop', (db, id) => {
      db.prepare('UPDATE scan_jobs SET icp=?, icp_inferred=4 WHERE id=?').run(JSON.stringify({ summary: 'Confirmed audience', ...filters }), id)
    })
    const provider = { ...signalProviders.anthropic, completeDetailed: async () => { throw failure } }
    let discovered = false
    try {
      await withEnv({ DAZL_HERMES_SEARCH: '0' }, async () => {
        const outcome = await runJob(s.db, s.job, {
          ...s.deps, providers: { ...signalProviders, anthropic: provider }, leadEngine: null, enrichImpl: null,
          discoverImpl: async () => { discovered = true; throw new Error('unexpected discovery') },
        })
        assert.equal(outcome, 'failed')
        assert.equal(s.row().error, error)
        assert.equal(discovered, false)
      })
    } finally { s.db.close() }
  })
}

test('the same reviewed choices reach area checks and role retrieval alongside typed exclusions', async () => {
  const { researchBrief } = await import('../lib/scan/brief-parts.ts')
  const { inWideArea } = await import('../lib/search/wide-area.ts')
  const { vacancyHints } = await import('../lib/search/vacancy-hints.ts')
  const brief = researchBrief('Teams in Europe. Skip: Switzerland', {
    signals: ['Hiring an engineer'], exclude: ['Austria', 'Head of Logistics', 'designers'],
  })
  assert.equal(inWideArea('Vienna, Austria', 'Europe', brief), false)
  assert.equal(inWideArea('Zurich, Switzerland', 'Europe', brief), false)
  assert.equal(inWideArea('Berlin, Germany', 'Europe', brief), true)
  const terms = vacancyHints(brief)
  assert.ok(terms.match('Berlin hiring engineers'))
  assert.ok(terms.excludedOnly('Berlin hiring designers'))
  assert.ok(terms.excludedOnly('Berlin "Head of Logistics"'))
  assert.equal(terms.excludedOnly('Berlin hiring engineers -"Head of Logistics"'), false)
})
