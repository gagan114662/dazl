// Reply handling through the operator's subscription link: judging whether a public thread's author is a buyer, and
// drafting a reply to it. With the link configured neither reads nor sends an API key, for an account with or without a
// saved key; a link that is down leaves the thread ungraded / the draft unwritten and never falls back to a paid call.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { draftReply, gradeBuyerIntent, listThreads } from '../lib/replies/threads.ts'
import { modelKeyOwner } from '../lib/ops/model-credential.ts'

const master = randomBytes(32)
const KEY = 'sk-ant-' + 'k'.repeat(90) + 'AAAA'
const LINK = 'http://127.0.0.1:48911/api/hermes/analyze'
const CONTRACT = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, subscription_auth: true }
interface Call { url: string; headers: Record<string, string>; body: string }
function link(reply: string, status = 200) {
  const calls: Call[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)])), body: init?.body ? String(init.body) : '' })
    if (url.endsWith('/health')) return Response.json(CONTRACT)
    return status === 200 ? Response.json({ response: reply, model: 'claude-sonnet-4-6', usage: { input_tokens: 200, output_tokens: 40 } }) : Response.json({ error: 'completion_unavailable' }, { status })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}
const withLink = async <T>(fn: () => Promise<T>): Promise<T> => {
  const names = ['HERMES_GATEWAY_URL', 'DAZL_HERMES_GATEWAY_TOKEN', 'DAZL_HERMES_SEARCH'] as const
  const before = names.map(n => process.env[n])
  Object.assign(process.env, { HERMES_GATEWAY_URL: LINK, DAZL_HERMES_GATEWAY_TOKEN: 'link-token', DAZL_HERMES_SEARCH: '1' })
  try { return await fn() } finally { names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i] }) }
}
function setup(withKey: boolean) {
  const d = new Database(':memory:'); migrateAllSqlite(d)
  if (withKey) saveKey(d, 't1', 'anthropic', KEY, master)
  d.prepare("INSERT INTO reply_threads (id, tenant_id, platform, url, title, quote, query, date, login_walled) VALUES (?, 't1', 'reddit', 'https://www.reddit.com/r/sales/comments/abc/x', 'What cold email software do you use?', 'Looking for a tool for our five-person sales team.', 'cold email software', '2026-10-22', 0)").run('a'.repeat(24))
  return d
}
const noKeyLeft = (calls: Call[]) => { for (const c of calls) { assert.ok(!c.url.includes('api.anthropic.com'), c.url); assert.equal(c.headers['x-api-key'], undefined); assert.ok(!JSON.stringify(c).includes(KEY)) } }
const thread = { title: 'What cold email software do you use?', quote: 'Looking for a tool for our five-person sales team.' }

for (const withKey of [false, true]) test(`buyer judgement and reply draft go through the subscription link (${withKey ? 'own key saved' : 'no key saved'})`, () => withLink(async () => {
  const d = setup(withKey)
  const judged = link('yes')
  assert.equal(await gradeBuyerIntent(d, 't1', thread, { fetchImpl: judged.fetchImpl, master, sells: 'Sales prospecting software' }), 'yes')
  noKeyLeft(judged.calls); assert.equal(judged.calls.filter(c => c.url === LINK).length, 1)
  assert.equal(JSON.parse(judged.calls.find(c => c.url === LINK)!.body).max_tokens, 200)
  const text = 'A few teams our size use a shared inbox plus a light sequencing tool; the main thing is keeping volume low and replies fast.'
  const drafted = link(text)
  const id = listThreads(d, 't1', 10)[0].id
  assert.deepEqual(await draftReply(d, 't1', id, { sells: 'Sales prospecting software', website: 'https://dazl.ai' }, { fetchImpl: drafted.fetchImpl, master, now: 1_800_000_000 }), { draft: text, status: 'draft' })
  noKeyLeft(drafted.calls); assert.equal(JSON.parse(drafted.calls.find(c => c.url === LINK)!.body).max_tokens, 800)
}))
test('a link that is down leaves the thread ungraded and the reply unwritten; nothing falls back to a paid call', () => withLink(async () => {
  const d = setup(true), down = link('yes', 502)
  assert.equal(await gradeBuyerIntent(d, 't1', thread, { fetchImpl: down.fetchImpl, master }), null)
  assert.deepEqual(await draftReply(d, 't1', listThreads(d, 't1', 10)[0].id, { sells: '', website: '' }, { fetchImpl: down.fetchImpl, master }), { error: 'upstream' })
  noKeyLeft(down.calls)
}))

// Intent (task brief, 2026-12-21): the later switch to API keys is one setting, off until set; once on, an account with no key of
// its own is served by the platform key instead of being told it has no key.
const withEnv = async <T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
  const before = Object.keys(vars).map(n => process.env[n])
  Object.assign(process.env, vars)
  try { return await fn() } finally { Object.keys(vars).forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i] }) }
}
const PLATFORM = 'sk-ant-' + 'p'.repeat(90) + 'BBBB'
function anthropic(text: string) {
  const seen: { url: string; key: string | null; owner: ReturnType<typeof modelKeyOwner> }[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    seen.push({ url: String(input), key: new Headers(init?.headers).get('x-api-key'), owner: modelKeyOwner() })
    return Response.json({ content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 30 }, model: 'claude-sonnet-4-6', stop_reason: 'end_turn' })
  }) as unknown as typeof fetch
  return { seen, fetchImpl }
}
test('with the api_key setting on, an account without a key is drafted for with the platform key', () => withEnv({ DAZL_MODEL_ACCESS: 'api_key', DAZL_TRIAL_ANTHROPIC_KEY: PLATFORM }, async () => {
  const d = setup(false), a = anthropic('Shared inbox plus a light sequencer works for a team that size.')
  const out = await draftReply(d, 't1', listThreads(d, 't1', 10)[0].id, { sells: 'Sales software', website: '' }, { fetchImpl: a.fetchImpl, master, now: 1_800_000_000 })
  assert.deepEqual(out, { draft: 'Shared inbox plus a light sequencer works for a team that size.', status: 'draft' })
  assert.deepEqual(a.seen.map(s => s.key), [PLATFORM])
  assert.deepEqual(a.seen.map(s => s.owner), ['platform'])
  const judged = anthropic('yes')
  assert.equal(await gradeBuyerIntent(d, 't1', thread, { fetchImpl: judged.fetchImpl, master }), 'yes')
  assert.deepEqual(judged.seen.map(s => s.owner), ['platform'])
}))
test('with the setting off, an account without a key still gets no_key even when a platform key is configured', () => withEnv({
  DAZL_MODEL_ACCESS: 'off', DAZL_TRIAL_ANTHROPIC_KEY: PLATFORM,
  HERMES_GATEWAY_URL: '', DAZL_HERMES_GATEWAY_TOKEN: '', DAZL_HERMES_SEARCH: '0',
}, async () => {
  const d = setup(false), a = anthropic('x')
  assert.deepEqual(await draftReply(d, 't1', listThreads(d, 't1', 10)[0].id, { sells: '', website: '' }, { fetchImpl: a.fetchImpl, master }), { error: 'no_key' })
  assert.equal(a.seen.length, 0)
}))

test('a tenant key stays customer-owned after the platform path', () => withEnv({
  DAZL_MODEL_ACCESS: 'off', HERMES_GATEWAY_URL: '', DAZL_HERMES_GATEWAY_TOKEN: '', DAZL_HERMES_SEARCH: '0',
}, async () => {
  const d = setup(true), a = anthropic('A useful reply with enough detail to be accepted.')
  const out = await draftReply(d, 't1', listThreads(d, 't1', 10)[0].id, { sells: 'Sales software', website: '' }, { fetchImpl: a.fetchImpl, master })
  assert.deepEqual(out, { draft: 'A useful reply with enough detail to be accepted.', status: 'draft' })
  assert.deepEqual(a.seen.map(s => [s.key, s.owner]), [[KEY, 'customer']])
}))
