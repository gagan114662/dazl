// #2552 (owner: "users just talk to Dazl. Conversation is the product."): what one message of Home's conversation may
// ask for (lib/talk/turn.ts), that reading it is one call on the owner's spend pool, and what dazl says back
// (app/app/talk/talk-words.ts): plain words, no record ids, a missing date, contact or source said as missing.
// The account's own key and a stub provider; nothing is billed or sent.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { poolRows } from '../lib/llm/spend-pool.ts'
import { interpretTurn, readTurn, talkInput, type TalkContext } from '../lib/talk/turn.ts'
import { sendAsSaid } from '../lib/talk/send-gate.ts'
import { explainLead, talkLead, talkTrouble } from '../app/app/talk/talk-words.ts'

const master = randomBytes(32)
const KEY = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const CTX: TalkContext = { sells: 'Walk-in cooler repair for restaurants', search: 'restaurants in Ottawa opening a second location', leads: ['Larkmoor Bistro', 'Fennick Noodle House'], focus: null, draft: false }

test('a message is taken with what the conversation shows, never with what the page says the account sells', () => {
  assert.deepEqual(talkInput({ message: '  only   Ontario ', search: CTX.search, leads: CTX.leads, focus: 2, draft: true, sells: 'something else' }),
    { message: 'only Ontario', ctx: { search: CTX.search, leads: CTX.leads, focus: 2, draft: true } })
  assert.deepEqual(talkInput({ message: 'Find bakeries' }), { message: 'Find bakeries', ctx: { search: null, leads: [], focus: null, draft: false } })
  for (const bad of [null, 'send it', {}, { message: '' }, { message: 'x'.repeat(601) }, { message: 'hi', search: 'ab' },
    { message: 'hi', leads: Array.from({ length: 21 }, (_, i) => `Company ${i}`) }, { message: 'hi', leads: [''] },
    { message: 'hi', leads: ['A'], focus: 2 }, { message: 'hi', leads: ['A'], focus: 0 }, { message: 'hi', draft: 'yes' }])
    assert.equal(talkInput(bad), null, JSON.stringify(bad)?.slice(0, 80))
})

test('the answer is one of five actions, or nothing', () => {
  assert.deepEqual(readTurn('{"do":"search","query":"restaurants in Ontario opening a second location","sells":null}'), { do: 'search', query: 'restaurants in Ontario opening a second location', sells: null })
  assert.deepEqual(readTurn('Here it is: {"do":"search","query":"bakeries in Halifax","sells":"Commercial oven servicing"} as asked'), { do: 'search', query: 'bakeries in Halifax', sells: 'Commercial oven servicing' })
  assert.deepEqual(readTurn('{"do":"search","query":"bakeries in Halifax","sells":"ab"}'), { do: 'search', query: 'bakeries in Halifax', sells: null }, 'an offer too short to search with is not taken')
  assert.deepEqual(readTurn('{"do":"explain","lead":2}'), { do: 'explain', lead: 2 })
  assert.deepEqual(readTurn('{"do":"draft","lead":20}'), { do: 'draft', lead: 20 })
  assert.deepEqual(readTurn('{"do":"send"}'), { do: 'send' })
  assert.deepEqual(readTurn('{"do":"say","text":"What do you sell?"}'), { do: 'say', text: 'What do you sell?' })
  for (const bad of ['Sure, I can help.', '[{"do":"send"}]', '{"do":"delete","lead":1}', '{"do":"explain","lead":0}', '{"do":"explain","lead":21}',
    '{"do":"draft","lead":"2"}', '{"do":"search","query":"ab"}', '{"do":"say","text":""}', JSON.stringify({ do: 'say', text: 'x'.repeat(401) })])
    assert.equal(readTurn(bad), null, bad.slice(0, 60))
})

const NONE = { DAZL_RUN_MAX_USD_USERS: undefined, DAZL_OWNER_MONTH_MAX_USD_USERS: undefined, DAZL_OWNER_DAY_MAX_USD: undefined, DAZL_OWNER_MONTH_MAX_USD: undefined, DAZL_ANTHROPIC_MODEL: undefined, HERMES_GATEWAY_URL: undefined, DAZL_MODEL_ACCESS: undefined }
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const before = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]))
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  try { return await fn() } finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}
const sent: { max_tokens: number; prompt: string }[] = []
const answering = (text: string, status = 200) => (async (_u: unknown, init?: { body?: string }) => {
  const body = JSON.parse(String(init?.body))
  sent.push({ max_tokens: body.max_tokens, prompt: body.messages[0].content })
  return new Response(JSON.stringify(status === 200 ? { id: 'msg_1', model: 'claude-sonnet-4-5', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 10 } } : { error: { type: 'api_error' } }), { status })
}) as unknown as typeof fetch
const settled = async (raw: Database.Database, owner: string) => (await poolRows(sqliteDb(raw), owner)).map(r => [r.period.slice(0, 2), Math.round(r.reserved_usd * 1e6) / 1e6, r.reported_usd, r.calls])

test('reading a message is one bounded call, reserved before it is sent and settled to its usage after', async () => {
  const raw = new Database(':memory:'); migrateAllSqlite(raw)
  saveKey(raw, 'T', 'anthropic', KEY, master)
  sent.length = 0
  await withEnv(NONE, async () => {
    assert.deepEqual(await interpretTurn(sqliteDb(raw), 'T', 'why is the second one a fit?', CTX, { fetchImpl: answering('{"do":"explain","lead":2}'), master }), { turn: { do: 'explain', lead: 2 } })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].max_tokens, 400, 'an action, or a two-sentence answer, and no more')
    assert.match(sent[0].prompt, /What the seller sells: "Walk-in cooler repair for restaurants"/)
    assert.match(sent[0].prompt, /1\. "Larkmoor Bistro"\n2\. "Fennick Noodle House"/)
    // 10 tokens in and 10 out at $3 and $15 a million: the day and the month each hold the settled cost.
    assert.deepEqual(await settled(raw, 'T'), [['d:', 0.00018, 0.00018, 1], ['m:', 0.00018, 0.00018, 1]])
    assert.deepEqual(await interpretTurn(sqliteDb(raw), 'T', 'hello', CTX, { fetchImpl: answering('Hello! How can I help?'), master }), { error: 'unreadable' })
    assert.deepEqual(await interpretTurn(sqliteDb(raw), 'T', 'hello', CTX, { fetchImpl: answering('', 500), master }), { error: 'unavailable' })
    assert.equal(sent.length, 3)
    assert.deepEqual(await interpretTurn(sqliteDb(raw), 'N', 'hello', CTX, { fetchImpl: answering('{"do":"send"}'), master }), { error: 'no_model' }, 'an account with no model key')
    assert.equal(sent.length, 3, 'no key: no call')
  })
  await withEnv({ ...NONE, DAZL_RUN_MAX_USD_USERS: 'T:0.0001' }, async () => {
    assert.deepEqual(await interpretTurn(sqliteDb(raw), 'T', 'send it', { ...CTX, draft: true }, { fetchImpl: answering('{"do":"send"}'), master }), { error: 'spend_limit' })
    assert.equal(sent.length, 3, 'past the owner\'s limit: refused before any call')
  })
})

// The leads route's row for a restaurant whose own news page announced a second location: no date, no contact found yet.
const ROW = {
  id: 'a1b2c3d4e5f6a7b8c9d0e1f2', name: '', company: 'Larkmoor Bistro', contact: null, signal: 'Opening a second location in the spring',
  source_url: 'https://larkmoorbistro.example/news/second-location', evidence_excerpt: 'We are opening our second location on Bank Street this spring, with a larger kitchen.',
  event_date: null, date_status: null, review_reason: null, fit: 8, intent: 7, why: 'A second kitchen needs cold storage installed and serviced.',
  icp_match: null, company_domain: 'larkmoorbistro.example', quarantined_at: null, confidence: 80, human_confirmed_at: null,
}

test('"why this one?" gives the reason, the page and its words, and says what is missing', () => {
  const lead = talkLead(ROW)
  assert.equal(explainLead(lead), 'Larkmoor Bistro: A second kitchen needs cold storage installed and serviced. larkmoorbistro.example says: \u201cWe are opening our second location on Bank Street this spring, with a larger kitchen.\u201d No dated source. I have not found a contact for it yet.')
  assert.doesNotMatch(explainLead(lead), new RegExp(ROW.id), 'no record id')
  const bare = talkLead({ ...ROW, source_url: 'not a link', evidence_excerpt: 'score_value {x}', why: 'fit_rationale: strong' })
  assert.equal(bare.source, null)
  assert.equal(explainLead(bare), 'Larkmoor Bistro: I could not put its reason in plain words. Leads shows the source. I have no source page for it. No dated source. I have not found a contact for it yet.')
})

test('a message that could not be read is said in plain words, never as its code', () => {
  for (const code of ['spend_limit', 'accounting_pending', 'spend_refused', 'rate_limited', 'unreadable', 'unavailable', 'no_model', 'forbidden', undefined]) {
    const said = talkTrouble(code)
    assert.match(said, /^[A-Z][^_{}]+[.?]$/, String(code))
    if (code) assert.equal(said.includes(code), false, code)
  }
  assert.match(talkTrouble('spend_limit'), /Nothing was charged for this one/)
})

// Review of #2552: "nothing is sent without approval", and the model reads "send it" beside company names taken from public
// pages. Its reading of send is acted on alone only for the person's own short command; anything else shows the button.
test('"send it" is taken on the model\'s reading alone only as a short command that names no lead and no number', () => {
  const leads = ['Larkmoor Bistro', 'Fennick Noodle House']
  for (const said of ['send it', 'Yes, send it now', 'envoie-le', 'Go ahead and send']) assert.equal(sendAsSaid(said, leads), true, said)
  for (const said of ['send it to Fennick Noodle House', 'why is 2 a fit?', 'send it to larkmoor   bistro', 'send it, then write to the other ones on the list', '']) {
    assert.equal(sendAsSaid(said, leads), false, said)
  }
})
