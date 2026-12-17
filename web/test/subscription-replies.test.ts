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
