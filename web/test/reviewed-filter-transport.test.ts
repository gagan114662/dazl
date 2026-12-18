import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reviewedCriteria } from '../lib/scan/brief-parts.ts'
import { gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'
gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')

const filters = { signals: ['A new location'], exclude: ['Suppliers', 'Founders in another country'] }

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
        assert.equal(await runJob(s.db, s.job, { ...s.deps, leadEngine: null }), 'done')
        assert.equal(plans.length, 1)
        const lines = plans[0].split('\n')
        assert.ok(lines.includes('BRIEF: ' + JSON.stringify(s.job.query)))
        assert.ok(lines.includes('REVIEWED SIGNALS TO LOOK FOR: ' + JSON.stringify(filters.signals)))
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
        ...s.deps, leadEngine: null, enrichImpl: null,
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
      assert.ok(lines.includes('Leave out: ' + exclude.join('; ')))
    })
  } finally { s.db.close() }
})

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
