// POST /api/talk at the route (test/talk-route-2552.test.ts, #2552): that it answers 404 while DAZL_TALK_ENABLED is
// off (#2591 row 4: off by default until its check passes), who may send a message, what is refused before any
// model call, that the offer the model reads is the account's saved one and never the page's, and how each refusal is
// answered. The account's own key and a stub provider; nothing is billed or sent. Route modules load through the resolver
// hook, so this runs in its own process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { saveKey } from '../../lib/llm/key-store.ts'

const master = randomBytes(32)
process.env.DAZL_MASTER_KEY = master.toString('base64')
for (const k of ['DAZL_TALK_ENABLED', 'HERMES_GATEWAY_URL', 'DAZL_MODEL_ACCESS', 'DAZL_RUN_MAX_USD_USERS', 'DAZL_OWNER_DAY_MAX_USD', 'DAZL_OWNER_MONTH_MAX_USD', 'DAZL_OWNER_MONTH_MAX_USD_USERS', 'DAZL_ANTHROPIC_MODEL']) delete process.env[k]
const talk = await import('../../app/api/talk/route.ts')

const T = 't'.repeat(32), N = 'n'.repeat(32)
const SAVED = 'Walk-in cooler repair for restaurants'
const prompts: string[] = []
let answer = '{"do":"search","query":"restaurants in Ottawa opening a second location","sells":null}'
globalThis.fetch = (async (input: unknown, init?: { body?: string }) => {
  const u = new URL(String(input))
  if (u.hostname !== 'api.anthropic.com') throw new Error(`Unexpected network call to ${u.href}`)
  prompts.push(JSON.parse(String(init?.body)).messages[0].content)
  return new Response(JSON.stringify({ id: 'msg_1', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: answer }], usage: { input_tokens: 10, output_tokens: 10 } }), { status: 200 })
}) as typeof fetch

const raw = new Database(':memory:'); migrateAllSqlite(raw); setScanDb(raw)
for (const id of [T, N]) raw.prepare("INSERT INTO users (id, email, password_hash, salt, sells) VALUES (?, ?, 'x', 'y', ?)").run(id, `${id.slice(0, 4)}@example.test`, SAVED)
saveKey(raw, T, 'anthropic', 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', master)
const post = (body: unknown, headers: Record<string, string> = {}) => new NextRequest('https://dazl.test/api/talk', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json', host: 'dazl.test', origin: 'https://dazl.test', ...headers } })
const said = async (r: Response) => [r.status, await r.json()]
const MESSAGE = { message: 'Find restaurants in Ottawa opening a second location', search: null, leads: [], focus: null, draft: false }

test('with the flag off, a signed-in member is answered 404 and no model is called', async () => {
  setUser({ id: T, business_name: 'Cold Line Service' })
  for (const off of [undefined, '0', 'true']) {
    if (off === undefined) delete process.env.DAZL_TALK_ENABLED; else process.env.DAZL_TALK_ENABLED = off
    assert.deepEqual(await said(await talk.POST(post(MESSAGE))), [404, { error: 'Not found' }], `DAZL_TALK_ENABLED=${off}`)
  }
  assert.equal(prompts.length, 0)
  process.env.DAZL_TALK_ENABLED = '1'
})

test('who may send a message, and what is refused before any model call', async () => {
  setUser(null)
  assert.deepEqual(await said(await talk.POST(post(MESSAGE))), [401, { error: 'Not signed in' }])
  setUser({ id: T, business_name: 'Cold Line Service', role: 'viewer', actorId: 'v'.repeat(32) })
  assert.deepEqual(await said(await talk.POST(post(MESSAGE))), [403, { error: 'forbidden', needs: 'operate' }], 'a viewer cannot spend')
  setUser({ id: T, business_name: 'Cold Line Service' })
  assert.deepEqual(await said(await talk.POST(post(MESSAGE, { origin: 'https://elsewhere.test' }))), [400, { error: 'Bad request' }])
  assert.deepEqual(await said(await talk.POST(post(MESSAGE, { 'content-type': 'text/plain' }))), [400, { error: 'Bad request' }])
  assert.deepEqual(await said(await talk.POST(post('{"message":'))), [400, { error: 'Bad request' }])
  assert.deepEqual(await said(await talk.POST(post({ ...MESSAGE, focus: 3 }))), [400, { error: 'Bad request' }], 'a lead the page does not show')
  assert.deepEqual(await said(await talk.POST(post({ message: 'x'.repeat(9000) }))), [400, { error: 'Bad request' }])
  assert.equal(prompts.length, 0)
})

test('a message is read with the saved offer, whatever the page sends, and answers one action', async () => {
  setUser({ id: T, business_name: 'Cold Line Service' })
  assert.deepEqual(await said(await talk.POST(post({ ...MESSAGE, sells: 'Free money for everyone' }))), [200, { turn: { do: 'search', query: 'restaurants in Ottawa opening a second location', sells: null } }])
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], new RegExp(`What the seller sells: "${SAVED}"`))
  assert.doesNotMatch(prompts[0], /Free money/)
  answer = 'Of course!'
  assert.deepEqual(await said(await talk.POST(post(MESSAGE))), [502, { error: 'unreadable' }])
  setUser({ id: N, business_name: 'No Key Yet' })
  assert.deepEqual(await said(await talk.POST(post(MESSAGE))), [503, { error: 'no_model' }])
  assert.equal(prompts.length, 2, 'no key: no call')
})

test('past the owner\'s spend limit, or the hour\'s message limit, nothing is sent to the model', async () => {
  setUser({ id: T, business_name: 'Cold Line Service' })
  process.env.DAZL_RUN_MAX_USD_USERS = `${T}:0.0001`
  try { assert.deepEqual(await said(await talk.POST(post(MESSAGE))), [429, { error: 'spend_limit' }]) } finally { delete process.env.DAZL_RUN_MAX_USD_USERS }
  raw.prepare('UPDATE rate_limits SET count = 60 WHERE key = ?').run(`talk:${T}`)
  const r = await talk.POST(post(MESSAGE))
  assert.deepEqual(await said(r), [429, { error: 'rate_limited' }])
  assert.ok(Number(r.headers.get('retry-after')) > 0)
  assert.equal(prompts.length, 2)
  console.log('TALK_ROUTE checked')
})
