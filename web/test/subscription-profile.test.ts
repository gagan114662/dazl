// When the operator's subscription link is configured, the profile is read from a website through it: the full read for an
// account with or without a saved key, no API key sent, no trial wallet touched, and a link that is down fails the read honestly
// instead of falling back to a paid call. Without the link the read is unchanged (test/icp-from-site*.test.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import type { Lookup } from '../lib/net/public-fetch.ts'
import { icpFromWebsite } from '../lib/scan/icp-from-site.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'

const master = randomBytes(32)
const KEY = 'sk-ant-' + 'k'.repeat(90) + 'AAAA'
const LINK = 'http://127.0.0.1:48911/api/hermes/analyze'
const CONTRACT = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, subscription_auth: true }
const pubLookup: Lookup = async () => [{ address: '93.184.216.34', family: 4 }]
const HTML = '<html><head><title>Acme</title></head><body>' + 'we sell crm tools to sales teams '.repeat(30) + '</body></html>'
const PROFILE = JSON.stringify({ sells: 'CRM cleanup for sales teams', summary: 'Sales ops teams at B2B SaaS companies that need CRM cleanup.', who: ['Sales ops managers'], industries: ['B2B SaaS'], sizes: [], where: [], signals: ['Hiring a CRM admin'], exclude: [] })
interface Call { url: string; headers: Record<string, string>; body: string }
function world(status = 200) {
  const calls: Call[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)])), body: init?.body ? String(init.body) : '' })
    if (url.startsWith('http://127.0.0.1:48911/health')) return Response.json(CONTRACT)
    if (url === LINK) return status === 200 ? Response.json({ response: PROFILE, model: 'claude-sonnet-4-6', usage: { input_tokens: 900, output_tokens: 200 }, stop_reason: 'end_turn' }) : Response.json({ error: 'completion_unavailable' }, { status })
    return new Response(HTML, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}
const withLink = async <T>(fn: () => Promise<T>): Promise<T> => {
  const names = ['HERMES_GATEWAY_URL', 'DAZL_HERMES_GATEWAY_TOKEN', 'DAZL_HERMES_SEARCH', 'DAZL_TRIAL_ANTHROPIC_KEY'] as const
  const before = names.map(n => process.env[n])
  Object.assign(process.env, { HERMES_GATEWAY_URL: LINK, DAZL_HERMES_GATEWAY_TOKEN: 'link-token', DAZL_HERMES_SEARCH: '1', DAZL_TRIAL_ANTHROPIC_KEY: KEY })
  try { return await fn() } finally { names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i] }) }
}
const db = (withKey: boolean) => { const d = new Database(':memory:'); migrateAllSqlite(d); if (withKey) saveKey(d, 'A', 'anthropic', KEY, master); return d }
const noKeyLeft = (calls: Call[]) => { for (const c of calls) { assert.ok(!c.url.includes('api.anthropic.com'), 'no direct Anthropic call: ' + c.url); assert.equal(c.headers['x-api-key'], undefined); assert.ok(!JSON.stringify(c).includes(KEY), 'no API key leaves the box') } }

for (const withKey of [false, true]) test(`the profile is read from the website through the subscription link (${withKey ? 'the account has its own key saved' : 'no key saved'})`, () => withLink(async () => {
  const { calls, fetchImpl } = world()
  let trialAsked = 0
  const out = await icpFromWebsite(db(withKey), 'A', 'https://acme.example', { master, lookup: pubLookup, fetchImpl, trial: async () => { trialAsked++; throw new Error('the trial wallet is not used') } })
  assert.ok('icp' in out, JSON.stringify(out))
  if ('icp' in out) { assert.match(out.icp.summary, /Sales ops/); assert.equal(out.sells, 'CRM cleanup for sales teams'); assert.equal(out.source, 'https://acme.example/') }
  assert.equal(trialAsked, 0)
  noKeyLeft(calls)
  const post = calls.filter(c => c.url === LINK)
  assert.equal(post.length, 1, 'one completion, no retry')
  assert.equal(post[0].headers.authorization, 'Bearer link-token')
  const body = JSON.parse(post[0].body)
  assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'model', 'prompt'])
  assert.equal(body.model, 'claude-sonnet-4-6'); assert.equal(body.max_tokens, 1200)
  assert.ok(Buffer.byteLength(body.prompt) <= 32000, 'the prompt fits what the link accepts')
}))
test('a link that is down fails the read honestly: no key problem is reported and nothing falls back to a paid call', () => withLink(async () => {
  for (const withKey of [false, true]) {
    const { calls, fetchImpl } = world(502)
    assert.deepEqual(await icpFromWebsite(db(withKey), 'A', 'https://acme.example', { master, lookup: pubLookup, fetchImpl }), { error: 'provider_failed' })
    noKeyLeft(calls)
  }
}))
test('a page with nothing readable never reaches the link', () => withLink(async () => {
  const calls: string[] = []
  const fetchImpl = (async (input: unknown) => { calls.push(String(input)); return new Response('<html><body>hi</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }) }) as unknown as typeof fetch
  assert.deepEqual(await icpFromWebsite(db(false), 'A', 'https://spa.example', { master, lookup: pubLookup, fetchImpl }), { error: 'js_only' })
  assert.ok(!calls.some(u => u.includes('48911')))
}))
