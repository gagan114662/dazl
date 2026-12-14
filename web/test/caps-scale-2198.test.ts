// docs/SPEC.md rule 3: "Fixed numeric caps scale with the number of companies found, or live in config. None silently drop leads."
// The discovery run's people pass used to stop at a fixed 12 leads and say nothing about the rest. These tests prove it now takes
// every lead that needs it when the money allows, stays bounded by the money left and by an operator setting, and says how many
// leads it did not reach. Generic fixtures only: no real company, place or industry.
import test from 'node:test'
import assert from 'node:assert/strict'
import { runDiscovery, configuredEnrichLeads, configuredWantShown, DEFAULT_WANT_SHOWN } from '../lib/discover/run.ts'
import type { DiscoverResult, DiscoveredLead } from '../lib/discover/agent.ts'
import { enrichLeads } from '../lib/discover/enrich.ts'
import { outcomeInputs } from '../lib/scan/progress.ts'
import { sseEvents, sseResponse } from './helpers/claude-sse.ts'

const lead = (company: string): DiscoveredLead => ({ company, domain: null, signal: 'opening a new site', signal_date: '2026-10-14', evidence_url: `https://news.example/${company.replace(/\W+/g, '-').toLowerCase()}`, evidence_quote: `${company} is opening a new site`, person: null, title: null, email: null, linkedin_url: null } as DiscoveredLead)
const result = (leads: DiscoveredLead[], usd: number): DiscoverResult => ({ leads, seen: leads.map(l => ({ url: l.evidence_url, title: l.company, page_age: null, text: `On 14 October 2026 ${l.company} is opening a new site.` })), usage: { usd, searches: 3, requests: 1 }, stop: 'end_turn', model: 'claude-test', note: null } as unknown as DiscoverResult)
const proofJudge: typeof fetch = async () => Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
const forty = Array.from({ length: 40 }, (_, i) => lead(`Company ${String(i + 1).padStart(2, '0')}`))
type Seen = { asked: number; max?: number }
const lookup = (seen: Seen) => async (leads: DiscoveredLead[], o: { maxLeads?: number }) => { seen.asked = leads.length; seen.max = o.maxLeads; return { leads: [], usage: { usd: 0, searches: 0, requests: 0 }, seen: [], enriched: 0 } }
const deps = (enrich: ReturnType<typeof lookup>) => ({ apiKey: 'k', fetch: proofJudge, discover: async () => result(forty, 0.3), enrich }) as unknown as Parameters<typeof runDiscovery>[2]
const withEnv = async <T>(name: string, value: string | undefined, fn: () => Promise<T>): Promise<T> => {
  const before = process.env[name]
  if (value === undefined) delete process.env[name]; else process.env[name] = value
  try { return await fn() } finally { if (before === undefined) delete process.env[name]; else process.env[name] = before }
}

test('40 companies found with money to spare: all 40 are looked up (more than the old fixed 12), and nothing is reported missing', async () => {
  const seen: Seen = { asked: 0 }
  const run = await withEnv('DAZL_DISCOVER_ENRICH_LEADS', undefined, () => runDiscovery({ query: 'q' }, { maxUsd: 5 }, deps(lookup(seen))))
  assert.equal(seen.asked, 40)
  assert.equal(seen.max, 40)
  assert.ok((seen.max ?? 0) > 12)
  assert.deepEqual(run.cut_short ?? [], [])
  assert.equal(run.people_not_looked_up, undefined)
})

test('40 companies found, money for some: the pass is bounded by the money left and the rest are counted and said', async () => {
  const seen: Seen = { asked: 0 }
  // US$1.00 to spend, US$0.30 spent by the search: US$0.70 pays for 15 leads at the people pass's worst case (US$0.045 each).
  const run = await withEnv('DAZL_DISCOVER_ENRICH_LEADS', undefined, () => runDiscovery({ query: 'q' }, { maxUsd: 1 }, deps(lookup(seen))))
  assert.equal(seen.max, 15)
  assert.ok((seen.max ?? 0) > 12, 'more than the old fixed 12, and still within the money')
  assert.deepEqual(run.cut_short, ['people_pass_partial_room'])
  assert.equal(run.people_not_looked_up, 25)
  const oi = outcomeInputs({ discover: { stop: run.stop, cut_short: run.cut_short, people_not_looked_up: run.people_not_looked_up } }, [{ collector: 'search:claude_discover', status: 'ok' }], 'done')
  assert.match(oi.partial_sources[0] ?? '', /25 more leads not researched for people and contacts yet/)
})

test("an operator's ceiling (DAZL_DISCOVER_ENRICH_LEADS) bounds the pass, and the leads it leaves are said under their own cause", async () => {
  const seen: Seen = { asked: 0 }
  const run = await withEnv('DAZL_DISCOVER_ENRICH_LEADS', '20', () => runDiscovery({ query: 'q' }, { maxUsd: 5 }, deps(lookup(seen))))
  assert.equal(seen.max, 20)
  assert.deepEqual(run.cut_short, ['people_pass_capped'])
  assert.equal(run.people_not_looked_up, 20)
})

test('the settings read only whole numbers; anything else keeps the default (scale with the leads, five shown wanted)', () => {
  assert.equal(configuredEnrichLeads({}), null)
  assert.equal(configuredEnrichLeads({ DAZL_DISCOVER_ENRICH_LEADS: '30' }), 30)
  assert.equal(configuredEnrichLeads({ DAZL_DISCOVER_ENRICH_LEADS: 'lots' }), null)
  assert.equal(configuredEnrichLeads({ DAZL_DISCOVER_ENRICH_LEADS: '-3' }), null)
  assert.equal(configuredWantShown({}), DEFAULT_WANT_SHOWN)
  assert.equal(configuredWantShown({ DAZL_DISCOVER_WANT_SHOWN: '40' }), 40)
  assert.equal(configuredWantShown({ DAZL_DISCOVER_WANT_SHOWN: '4.5' }), DEFAULT_WANT_SHOWN)
})

test('the second search runs while fewer leads are shown than the configured goal', async () => {
  let calls = 0
  const discover = async () => { calls++; return result(calls === 1 ? forty.slice(0, 8) : forty.slice(8, 16), 0.3) }
  const run = await withEnv('DAZL_DISCOVER_WANT_SHOWN', '30', () => runDiscovery({ query: 'q' }, { maxUsd: 5 }, { apiKey: 'k', fetch: proofJudge, discover, enrich: null } as unknown as Parameters<typeof runDiscovery>[2]))
  assert.equal(calls, 2, 'eight shown is fewer than the goal of 30: a second search for different companies')
  assert.equal(run.leads.length, 16)
})

test('enrichLeads with no limit of its own looks up every lead that needs it (it used to stop at 12)', async () => {
  let requests = 0
  const fetch: typeof globalThis.fetch = async () => {
    requests++
    return sseResponse(sseEvents({ id: 'msg_fixture', model: 'claude-haiku-5-5', stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify({ domain: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null }) }],
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: { web_search_requests: 0 } } }))
  }
  const leads = forty.slice(0, 15)
  const out = await enrichLeads(leads, {}, { apiKey: 'fixture-only', fetch })
  assert.equal(out.accountingUncertain, false)
  assert.equal(requests, 15)
  assert.equal(out.leads.length, 15, 'every lead comes back, looked up or not')
})

test('the other per-scan counts are settings with their old defaults: job-board lookups, missing-half searches, held-company lookups, feed intake', async () => {
  const { boardLookups } = await import('../lib/scan/sales-hiring-gate.ts')
  const { corroborateMax, MAX_CORROBORATE } = await import('../lib/scan/corroborate.ts')
  const { fallbackMax, fallbackTargets, MAX_FALLBACK } = await import('../lib/scan/blocked-fallback.ts')
  const { feedLeads, MAX_FEED_LEADS } = await import('../lib/scan/job-feed.ts')
  assert.equal(boardLookups({}), 20); assert.equal(boardLookups({ DAZL_BOARD_LOOKUPS: '60' }), 60); assert.equal(boardLookups({ DAZL_BOARD_LOOKUPS: '0' }), 20)
  assert.equal(corroborateMax({}), MAX_CORROBORATE); assert.equal(corroborateMax({ DAZL_CORROBORATE_MAX: '9' }), 9)
  assert.equal(fallbackMax({}), MAX_FALLBACK); assert.equal(fallbackMax({ DAZL_FALLBACK_MAX: '8' }), 8)
  assert.equal(feedLeads({}), MAX_FEED_LEADS); assert.equal(feedLeads({ DAZL_FEED_LEADS: '25' }), 25); assert.equal(feedLeads({ DAZL_FEED_LEADS: 'many' }), MAX_FEED_LEADS)
  const held = Array.from({ length: 10 }, (_, i) => ({ company: `Held Co ${i}`, signal: 'opened a site', source_url: `https://blocked.example/${i}`, review_reason: 'blocked_by_site' }))
  assert.equal(fallbackTargets(held, ['Riverton']).length, MAX_FALLBACK)
  assert.equal(await withEnv('DAZL_FALLBACK_MAX', '10', async () => fallbackTargets(held, ['Riverton']).length), 10)
})
