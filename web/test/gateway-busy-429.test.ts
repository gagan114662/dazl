// A 429 the gateway sends because all its slots are taken comes before any model call. It must not end the customer's search as a
// provider rate limit. The provider's own 429 still ends it, and is never sent again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { CONTRACT, GATEWAY, gatewayEnv, scanOf, withEnv, world, type ModelCall } from './helpers/search-budget-world.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

gatewayEnv()
const { runJob } = await import('../lib/scan/runner.ts')
const { subscriptionProvider } = await import('../lib/llm/subscription-provider.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const { ProviderError } = await import('../lib/llm/provider.ts')
const busy = (error = 'gateway_expired') => Response.json({ error }, { status: 429 })

async function search(onModel: (call: ModelCall) => Response | void) {
  const previous = globalThis.fetch, w = world({ companies: 4, onModel }), deadlines: number[] = []
  globalThis.fetch = async (input, init) => {
    if (String(input) === GATEWAY) deadlines.push(Number(new Headers(init?.headers).get('X-Dazl-Deadline-Ms')))
    return w.fetch(input, init)
  }
  try {
    return await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_SCAN_CAP_CAD: '1.5', DAZL_SEARCH_RESEARCH_PARALLEL: '1', SITECRAWL_ENABLED: '0' }, async () => {
      const scan = await scanOf(w)
      return { result: await runJob(scan.db, scan.job, scan.deps), scan, w, deadlines }
    })
  } finally { globalThis.fetch = previous }
}

for (const stage of ['buyer_company_plan', 'buyer_candidates', 'buyer_research_turn']) {
  test(`a busy gateway at ${stage} is asked again and the search finishes`, async () => {
    let turned = 0
    const { result, scan, w } = await search(call => { if (call.kind === stage && turned < 2) { turned++; return busy(turned === 1 ? 'gateway_refused' : 'gateway_expired') } })
    assert.equal(turned, 2)
    assert.equal(result, 'done')
    assert.equal(scan.row().error, null)
    assert.deepEqual(scan.leads().map(l => l.company).sort(), w.companies)
    assert.equal(scan.calls().length, w.calls.length - 2, 'a question that never ran is not counted as another call')
    assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0), '#2726: answered questions came from the subscription')
    assert.equal(Number(scan.report().discover?.usd).toFixed(3), ((w.calls.length - 2) * 0.003).toFixed(3))
  })
}

test('a gateway that stays busy costs nothing, skips that company and keeps the rest', async () => {
  const { result, scan, w } = await search(call => { if (call.company === 'Buyer 1 Offices') return busy() })
  assert.equal(result, 'done')
  assert.deepEqual(scan.leads().map(l => l.company).sort(), w.companies.filter(c => c !== 'Buyer 1 Offices'))
  assert.equal(w.calls.filter(c => c.company === 'Buyer 1 Offices').length, 3)
  assert.equal(scan.calls().length, w.calls.length - 2, 'three busy responses leave one ledger entry and no model answer')
  assert.equal(scan.report().discover?.requests, scan.calls().length - 1)
  assert.ok(scan.calls().every(c => c.status === 'settled' && c.actual_usd === 0), '#2726: completed subscription answers cost nothing too')
})

for (const [name, answer] of [
  ['the provider\'s limit', () => Response.json({ error: 'completion_unavailable' }, { status: 429 })],
  ['a busy word beside other fields', () => Response.json({ error: 'gateway_expired', usage: { input_tokens: 5 } }, { status: 429 })],
  ['a busy word on another status', () => Response.json({ error: 'gateway_expired' }, { status: 500 })],
] as const) test(`control: ${name} is sent once and ends the search`, async () => {
  const { result, scan, w } = await search(call => { if (call.company === 'Buyer 1 Offices') return answer() })
  assert.equal(result, 'failed')
  assert.equal(scan.row().error, name.endsWith('status') ? 'accounting_uncertain' : 'provider_rate_limited')
  assert.equal(w.calls.filter(c => c.company === 'Buyer 1 Offices').length, 1)
  assert.equal(scan.calls().filter(c => c.actual_usd === null).length, 1, 'its estimate is kept')
})

test('the other steps of a search ask a busy gateway again, and say nothing was sent when it stays busy', async () => {
  const link = (answers: Response[]) => {
    let sent = 0
    const f = (async (input: unknown) => new URL(String(input)).pathname === '/health' ? Response.json({ ...CONTRACT, subscription_auth: true }) : (sent++, answers.shift()!)) as typeof fetch
    return { f, sent: () => sent }
  }
  await withEnv({ DAZL_HERMES_SEARCH: '1' }, () => runWithoutAccountSpend('test', async () => {
    const ok = link([busy(), Response.json({ text: 'yes', model: 'claude-sonnet-4-6', usage: { input_tokens: 1, output_tokens: 1 } })])
    assert.equal(await subscriptionProvider.complete!('', 'question', ok.f), 'yes')
    const never = link([busy(), busy(), busy()])
    await assert.rejects(subscriptionProvider.complete!('', 'question', never.f), (e: unknown) => e instanceof ProviderError && e.charge === 'none')
    assert.equal(never.sent(), 3)
    const limit = link([Response.json({ error: 'completion_unavailable' }, { status: 429 })])
    await assert.rejects(subscriptionProvider.complete!('', 'question', limit.f), (e: unknown) => e instanceof ProviderError && e.charge === 'rejected')
    assert.equal(limit.sent(), 1)
  }))
})
