// A search that runs on the operator's subscription (Hermes search) makes its other model steps - matching the request
// against the saved profile, drafting a profile, grading - through the subscription link too, never with a placeholder key
// against the vendor API. The free token counter (a vendor API call) is not used on that path. Injected providers and a
// deployment without the link are left exactly as they were.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { scanModelProviders, subscriptionProvider } from '../lib/llm/subscription-provider.ts'
import { providers, type Provider } from '../lib/llm/provider.ts'
import { resolveSearchProfile } from '../lib/scan/profile-match.ts'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'

const LINK = { HERMES_GATEWAY_URL: 'http://127.0.0.1:48911/api/hermes/analyze', DAZL_HERMES_GATEWAY_TOKEN: 'link-token', DAZL_HERMES_SEARCH: '1' }
const fake: Record<string, Provider> = { anthropic: { research: async () => ({ text: '', citedUrls: [] }) }, openai: { research: async () => ({ text: '', citedUrls: [] }) } }

test('a subscription search uses the link for its model steps and skips the vendor token counter', () => {
  const r = scanModelProviders(providers, { injected: false, subscriptionSearch: true }, LINK)
  assert.equal(r.providers.anthropic, subscriptionProvider); assert.equal(r.providers.openai, providers.openai); assert.equal(r.countTokens, false)
})
test('an own-key search, an injected provider set, and a deployment without the link are unchanged', () => {
  assert.deepEqual(scanModelProviders(providers, { injected: false, subscriptionSearch: false }, LINK), { providers, countTokens: true })
  assert.deepEqual(scanModelProviders(fake, { injected: true, subscriptionSearch: true }, LINK), { providers: fake, countTokens: true })
  assert.deepEqual(scanModelProviders(providers, { injected: false, subscriptionSearch: true }, {}), { providers, countTokens: true })
  assert.deepEqual(scanModelProviders(providers, { injected: false, subscriptionSearch: true }, { ...LINK, DAZL_HERMES_GATEWAY_TOKEN: '' }), { providers, countTokens: true })
})
test('matching a request against the saved profile goes through the link: no key header, no vendor address', async () => {
  const before = { ...process.env }; Object.assign(process.env, LINK)
  const calls: { url: string; headers: Record<string, string> }[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input); calls.push({ url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)])) })
    if (url.endsWith('/health')) return Response.json({ completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, subscription_auth: true })
    return Response.json({ response: '{"decision":"keep"}', model: 'claude-sonnet-4-6', usage: { input_tokens: 300, output_tokens: 8 } })
  }) as unknown as typeof fetch
  try {
    const saved = { summary: 'Dental practices', who: ['Practice owner'], industries: ['Dental'], sizes: [], where: ['Ohio'], signals: [], exclude: [] }
    const chosen = scanModelProviders(providers, { injected: false, subscriptionSearch: true }).providers.anthropic
    const r = await runWithoutAccountSpend('test', () => resolveSearchProfile('dental practices in Ohio', saved as never, 'hermes-search', fetchImpl, chosen.complete!))
    assert.equal(r.source, 'carried')
    assert.equal(calls.filter(c => c.url === LINK.HERMES_GATEWAY_URL).length, 1)
    assert.match(calls.find(c => c.url === LINK.HERMES_GATEWAY_URL)!.headers['x-dazl-deadline-ms'], /^\d{13}$/)
    assert.equal(calls.find(c => c.url.endsWith('/health'))!.headers['x-dazl-deadline-ms'], undefined)
    for (const c of calls) { assert.ok(!c.url.includes('api.anthropic.com')); assert.equal(c.headers['x-api-key'], undefined); assert.ok(!JSON.stringify(c).includes('hermes-search')) }
  } finally { for (const k of Object.keys(LINK)) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k] } }
})
test('the scan runner takes its providers and its token-counter choice from that one decision', () => {
  const src = readFileSync(new URL('../lib/scan/runner.ts', import.meta.url), 'utf8')
  assert.match(src, /scanModelProviders\(deps\.providers \?\? providers, \{ injected: deps\.providers !== undefined, subscriptionSearch: useHermesSearch \}\)/)
  assert.match(src, /scanModel\.countTokens && vendor === 'anthropic' && !trial \? anthropicCountTokens : undefined/)
})
test('a fit check picks the link when it is configured (no key read), and the account\'s own key otherwise', async () => {
  const { fitCheckAccess } = await import('../lib/llm/subscription-provider.ts')
  let keyReads = 0
  const own = () => { keyReads++; return { vendor: 'anthropic' as const, provider: providers.anthropic, apiKey: 'sk-own' } }
  const viaLink = fitCheckAccess(own, LINK)
  assert.equal(viaLink.provider, subscriptionProvider); assert.equal(viaLink.vendor, 'anthropic'); assert.equal(keyReads, 0)
  assert.ok(viaLink.apiKey && !viaLink.apiKey.startsWith('sk-'), 'a label, never a key')
  assert.equal(viaLink.provider!.configuredModel!(), 'claude-sonnet-4-6', 'the model the person is shown and approves is the one the link serves')
  assert.deepEqual(fitCheckAccess(own, {}), { vendor: 'anthropic', provider: providers.anthropic, apiKey: 'sk-own' }); assert.equal(keyReads, 1)
  assert.deepEqual(fitCheckAccess(() => ({ vendor: null, provider: null, apiKey: null }), {}), { vendor: null, provider: null, apiKey: null })
})
test('both fit-check routes take their model access from that one choice', () => {
  for (const f of ['../app/api/leads/qualify/route.ts', '../app/api/leads/qualify-preview/route.ts'])
    assert.match(readFileSync(new URL(f, import.meta.url), 'utf8'), /fitCheckAccess\(/, f)
})
