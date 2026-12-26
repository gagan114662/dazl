// When the operator's subscription link is configured, message drafting and follow-ups are written through it and never through a
// direct Anthropic API call: no API key leaves the box, nothing falls back to a paid call when the link is down, and the
// account's spend limits still apply. Without the link the direct path is unchanged (test/llm-usage.test.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateKeys, saveKey } from '../lib/llm/key-store.ts'
import { migrateScan } from '../lib/scan/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migratePlans } from '../lib/plans.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { saveSettings, createDraft } from '../lib/outreach/service.ts'
import { polishDraft, llmFollowupText } from '../lib/outreach/draft-llm.ts'
import { migrateMemory, saveMemory } from '../lib/memory.ts'
import { subscriptionLink, subscriptionProvider } from '../lib/llm/subscription-provider.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'

const master = randomBytes(32)
const KEY = 'sk-ant-' + 'k'.repeat(90) + 'AAAA'
const LINK = 'http://127.0.0.1:48911/api/hermes/analyze'
const CONTRACT = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, subscription_auth: true }
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status })
function setup(withKey: boolean) {
  const db = new Database(':memory:')
  migrateScan(db); migrateKeys(db); migratePlans(db); migrateConnectors(db); migrateOutreach(db); migrateMemory(db)
  if (withKey) saveKey(db, 'A', 'anthropic', KEY, master)
  saveSettings(db, 'A', { sender_name: 'G', postal_address: '1 King St W, Toronto ON, Canada', booking_url: null })
  saveMemory(db, 'A', { positioning: 'software that ramps new sales hires' })
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES ('j1', 'A', 'b', 'i', 'l', 'running')").run()
  db.prepare("INSERT INTO leads (id, scan_job_id, name, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES ('l1', 'j1', 'Pat', 'Acme', 'pat@acme.com', 'hiring AEs', 'https://n.com/a', 'quote', 80)").run()
  db.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review'").run()
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = 'j1'").run()
  return db
}
interface Call { url: string; headers: Record<string, string>; body: Record<string, unknown> | null }
function link(reply: string, opts: { health?: unknown; status?: number } = {}) {
  const calls: Call[] = []
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])), body: init?.body ? JSON.parse(String(init.body)) : null })
    if (url.endsWith('/health')) return json(opts.health ?? CONTRACT)
    if (opts.status) return json({ error: 'completion_unavailable' }, opts.status)
    return json({ response: reply, model: 'claude-sonnet-4-6', usage: { input_tokens: 120, output_tokens: 60 }, stop_reason: 'end_turn' })
  }) as unknown as typeof fetch
  return { calls, fetchImpl }
}
const withLink = async <T>(fn: () => Promise<T>): Promise<T> => {
  const names = ['HERMES_GATEWAY_URL', 'DAZL_HERMES_GATEWAY_TOKEN', 'DAZL_HERMES_SEARCH', 'DAZL_TRIAL_ANTHROPIC_KEY'] as const
  const before = names.map(n => process.env[n])
  Object.assign(process.env, { HERMES_GATEWAY_URL: LINK, DAZL_HERMES_GATEWAY_TOKEN: 'link-token', DAZL_HERMES_SEARCH: '1', DAZL_TRIAL_ANTHROPIC_KEY: KEY })
  try { return await fn() } finally { names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i] }) }
}
const DRAFT = 'Subject: Saw the hiring\n\nHi Pat,\n\nSaw the AE hiring reported. We help teams ramp new hires. Worth a short call?\n\nThanks,'
const noKeyLeft = (calls: Call[]) => { for (const c of calls) { assert.ok(!c.url.includes('api.anthropic.com'), 'no direct Anthropic call: ' + c.url); assert.equal(c.headers['x-api-key'], undefined); assert.ok(!JSON.stringify(c).includes(KEY), 'no API key leaves the box') } }

test('the link is in use only when its address, its token and the subscription switch are all set', () => {
  assert.equal(subscriptionLink({}), null)
  assert.equal(subscriptionLink({ HERMES_GATEWAY_URL: LINK, DAZL_HERMES_GATEWAY_TOKEN: 't' }), null)
  assert.equal(subscriptionLink({ HERMES_GATEWAY_URL: LINK, DAZL_HERMES_SEARCH: '1' }), null)
  assert.deepEqual(subscriptionLink({ HERMES_GATEWAY_URL: LINK, DAZL_HERMES_GATEWAY_TOKEN: 't', DAZL_HERMES_SEARCH: '1' }), { url: LINK, token: 't' })
})
for (const withKey of [false, true]) test(`a draft is written through the subscription link (${withKey ? 'the account has its own key saved' : 'no key saved'})`, () => withLink(async () => {
  const db = setup(withKey), { calls, fetchImpl } = link(DRAFT)
  const id = createDraft(db, 'A', 'l1', 'Dazl')
  const r = await polishDraft(db, 'A', id, 'Dazl', { master, fetchImpl })
  assert.equal(r.rewritten, true, JSON.stringify(r))
  noKeyLeft(calls)
  const post = calls.filter(c => c.url === LINK)
  assert.equal(post.length, 1, 'one completion, no retry')
  assert.equal(post[0].headers.authorization, 'Bearer link-token')
  assert.deepEqual(Object.keys(post[0].body!).sort(), ['max_tokens', 'model', 'prompt'])
  assert.equal(post[0].body!.model, 'claude-sonnet-4-6'); assert.equal(post[0].body!.max_tokens, 600)
  assert.equal((db.prepare('SELECT subject FROM outreach_messages WHERE id = ?').get(id) as { subject: string }).subject, 'Saw the hiring')
  const row = db.prepare('SELECT vendor, model, outcome, purpose, input_tokens, output_tokens FROM outreach_llm_usage').get()
  assert.deepEqual({ ...(row as object) }, { vendor: 'anthropic', model: 'claude-sonnet-4-6', outcome: 'rewritten', purpose: 'polish_platform', input_tokens: 120, output_tokens: 60 })
}))
test('a follow-up is written through the subscription link, for an account with no key of its own', () => withLink(async () => {
  const db = setup(false), body = 'Hi Pat, just checking in on my earlier note. Would a short call next week make sense? https://cal.com/g/15'
  const { calls, fetchImpl } = link(body)
  const t = await llmFollowupText(db, 'A', 0, { company: 'Acme', name: 'Pat', signal: 'hiring AEs', source_url: 'https://n.com/a' }, 'Dazl', 'https://cal.com/g/15', { master, fetchImpl })
  assert.equal(t, body); noKeyLeft(calls)
  assert.equal(calls.filter(c => c.url === LINK)[0].body!.max_tokens, 400)
}))
test('when the link is down or refuses, the template stays and nothing falls back to a paid call', () => withLink(async () => {
  for (const opts of [{ status: 502 }, { status: 429 }, { health: { ...CONTRACT, subscription_auth: false } }, { health: { ...CONTRACT, tool_calls: true } }, { health: { ...CONTRACT, model: 'claude-opus-4' } }]) {
    const db = setup(true), { calls, fetchImpl } = link(DRAFT, opts)
    const id = createDraft(db, 'A', 'l1', 'Dazl')
    assert.deepEqual(await polishDraft(db, 'A', id, 'Dazl', { master, fetchImpl }), { rewritten: false, reason: 'error' }, JSON.stringify(opts))
    noKeyLeft(calls)
    if (opts.health) assert.equal(calls.filter(c => c.url === LINK).length, 0, 'an unbounded or non-subscription link is never sent a prompt')
  }
}))
test('a prompt or answer size the link does not accept is refused before anything is sent', () => withLink(async () => {
  const { calls, fetchImpl } = link(DRAFT)
  await assert.rejects(subscriptionProvider.completeDetailed!('', 'x'.repeat(32001), fetchImpl, 600), SpendRefused)
  await assert.rejects(subscriptionProvider.completeDetailed!('', 'short', fetchImpl, 4097), SpendRefused)
  assert.equal(calls.length, 0)
}))
test('sequence follow-up steps are written through the subscription link too', () => withLink(async () => {
  const { migrateAllSqlite } = await import('../lib/db/sqlite-migrations.ts')
  const { createSequence, draftSequenceSteps } = await import('../lib/outreach/sequences.ts')
  for (const withKey of [false, true]) {
    const db = new Database(':memory:'); migrateAllSqlite(db)
    if (withKey) saveKey(db, 'A', 'anthropic', KEY, master)
    saveSettings(db, 'A', { sender_name: 'G', postal_address: '1 King St W, Toronto ON, Canada', booking_url: null })
    saveMemory(db, 'A', { positioning: 'software that ramps new sales hires' })
    db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES ('j1', 'A', 'b', 'i', 'l', 'running')").run()
    db.prepare("INSERT INTO leads (id, scan_job_id, name, company, contact, signal, source_url, evidence_excerpt, confidence, human_confirmed_at, human_confirmed_from) VALUES ('l1', 'j1', 'Pat', 'Acme', 'pat@acme.example', 'hiring AEs', 'https://n.example/a', 'quote', 80, 1800000000, 'test_review')").run()
    db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = 'j1'").run()
    const seq = createSequence(db, 'A', createDraft(db, 'A', 'l1', 'Acme'))
    const nudge = 'Hi Pat, a quick nudge about my earlier email. Worth a short call this week?\n\nThanks,'
    const { calls, fetchImpl } = link(nudge)
    await draftSequenceSteps(db, 'A', seq, 'Acme', { fetchImpl, master })
    noKeyLeft(calls)
    assert.equal(calls.filter(c => c.url === LINK).length, 2, 'one completion per follow-up step')
    assert.deepEqual((db.prepare('SELECT body FROM sequence_steps WHERE sequence_id = ? AND step > 1 ORDER BY step').all(seq) as { body: string }[]).map(b => b.body), [nudge, nudge])
  }
}))
test('#2668 sequence rewrites to a shared inbox require an exact neutral greeting', () => withLink(async () => {
  const { migrateAllSqlite } = await import('../lib/db/sqlite-migrations.ts')
  const { createSequence, draftSequenceSteps } = await import('../lib/outreach/sequences.ts')
  const db = setup(false)
  try {
    migrateAllSqlite(db)
    db.prepare("UPDATE leads SET contact = 'info@acme.com', company_domain = 'acme.com' WHERE id = 'l1'").run()
    const id = createSequence(db, 'A', createDraft(db, 'A', 'l1', 'Acme', { manual: true }))
    const bodies = () => (db.prepare('SELECT body FROM sequence_steps WHERE sequence_id = ? ORDER BY step').all(id) as { body: string }[]).map(step => step.body)
    const original = bodies()
    const rest = '\n\nFollowing up on my note. Worth a short call this week?\n\nThanks,'
    for (const greeting of ['Hi Pat,', 'Hi there, Pat,', 'Hi there,']) {
      const reply = greeting + rest
      const { calls, fetchImpl } = link(reply)
      await draftSequenceSteps(db, 'A', id, 'Acme', { fetchImpl, master })
      noKeyLeft(calls)
      const completions = calls.filter(call => call.url === LINK)
      assert.equal(completions.length, 2)
      for (const call of completions) {
        assert.match(String(call.body?.prompt), /Write the greeting line as exactly "Hi there,"/)
        assert.doesNotMatch(String(call.body?.prompt), /\bPat\b/)
      }
      assert.deepEqual(bodies(), greeting === 'Hi there,' ? [original[0], reply, reply] : original)
    }
  } finally {
    db.close()
  }
}))
test('the drafting instructions forbid every congratulation, because the claim guard discards any draft that congratulates', () => withLink(async () => {
  const db = setup(false), { calls, fetchImpl } = link(DRAFT)
  await polishDraft(db, 'A', createDraft(db, 'A', 'l1', 'Dazl'), 'Dazl', { master, fetchImpl })
  const prompt = String(calls.find(c => c.url === LINK)!.body!.prompt)
  assert.match(prompt, /Never congratulate them on anything/)
  const db2 = setup(false), guarded = link('Subject: Congrats on the move\n\nHi Pat,\n\nCongratulations on the new office. We help teams ramp new hires. Worth a short call?\n\nThanks,')
  const r = await polishDraft(db2, 'A', createDraft(db2, 'A', 'l1', 'Dazl'), 'Dazl', { master, fetchImpl: guarded.fetchImpl })
  assert.equal(r.rewritten, false); assert.equal('reason' in r && r.reason, 'blocked_claim', 'the guard still discards a draft that congratulates anyway')
}))

test('rewrite pairs the offer with checked evidence and only a supported event day', () => withLink(async () => {
  for (const [proof, review, confidence, includeQuote, includeDay] of [
    ['page_bound', null, 80, true, true],
    [null, null, 80, true, false],
    ['page_bound', 'check source', 80, false, false],
    ['page_bound', null, null, false, false],
  ] as const) {
    const db = setup(false), { calls, fetchImpl } = link(DRAFT)
    try {
      const id = createDraft(db, 'A', 'l1', 'Dazl')
      db.prepare("UPDATE leads SET evidence_excerpt = 'original page wording', event_date = '2025-11-12', event_date_proof = ?, review_reason = ?, confidence = ? WHERE id = 'l1'").run(proof, review, confidence)
      await polishDraft(db, 'A', id, 'Dazl', { master, fetchImpl })
      const prompt = String(calls.find(c => c.url === LINK)!.body!.prompt)
      assert.match(prompt, /software that ramps new sales hires/)
      assert.equal(prompt.includes('original page wording'), includeQuote)
      assert.equal(prompt.includes('2025-11-12'), includeDay)
      assert.equal(prompt.includes('hiring AEs'), includeQuote)
      assert.equal(prompt.includes('https://n.com/a'), includeQuote)
      if (!includeQuote) {
        assert.match(prompt, /Do not tie the offer to an event/)
        assert.doesNotMatch(prompt, /noticed the posting|Connect the offer to the reported event/)
      } else if (!includeDay) assert.match(prompt, /verified event date: null/)
      assert.match(prompt, /Never assume a purchase/)
    } finally { db.close() }
  }
}))

test('#2258 an orphaned cross-workspace draft cannot send lead details to a model', () => withLink(async () => {
  const db = setup(false), { calls, fetchImpl } = link(DRAFT)
  try {
    const id = createDraft(db, 'A', 'l1', 'Dazl')
    db.prepare("UPDATE scan_jobs SET user_id = 'B' WHERE id = 'j1'").run()
    const result = await polishDraft(db, 'A', id, 'Dazl', { master, fetchImpl })
    assert.equal(calls.length, 0)
    assert.equal(result.rewritten, false)
  } finally { db.close() }
}))

test('#2258 a rewrite cannot follow a changed recipient or a cross-workspace unsubscribe', () => withLink(async () => {
  for (const change of ['recipient', 'unsubscribe', 'workspace']) {
    const db = setup(false), { fetchImpl } = link(DRAFT)
    try {
      const id = createDraft(db, 'A', 'l1', 'Dazl')
      const read = () => db.prepare('SELECT subject, body, words_rev FROM outreach_messages WHERE id = ?').get(id)
      const before = read()
      const result = await polishDraft(db, 'A', id, 'Dazl', { master, fetchImpl: async (input, init) => {
        if (String(input) === LINK) {
          if (change === 'recipient') db.prepare("UPDATE outreach_messages SET to_email = 'other@acme.com' WHERE id = ?").run(id)
          else if (change === 'workspace') db.prepare("UPDATE scan_jobs SET user_id = 'B' WHERE id = 'j1'").run()
          else db.prepare("INSERT INTO suppressions (tenant_id, email, reason) VALUES ('B', 'pat@acme.com', 'unsubscribe')").run()
        }
        return fetchImpl(input, init)
      } })
      assert.equal(result.rewritten, false, change)
      assert.deepEqual(read(), before, change)
      assert.equal(db.prepare("SELECT outcome FROM outreach_llm_usage WHERE message_id = ?").pluck().get(id), 'superseded')
    } finally { db.close() }
  }
}))

test('#2258 a draft already covered by an unsubscribe does not trigger a rewrite', () => withLink(async () => {
  const db = setup(false), { calls, fetchImpl } = link(DRAFT)
  try {
    const id = createDraft(db, 'A', 'l1', 'Dazl')
    db.prepare("INSERT INTO suppressions (tenant_id, email, reason) VALUES ('B', 'pat@acme.com', 'unsubscribe')").run()
    const result = await polishDraft(db, 'A', id, 'Dazl', { master, fetchImpl })
    assert.equal(calls.length, 0)
    assert.equal(result.rewritten, false)
  } finally { db.close() }
}))

test('#2258 warm follow-ups omit source claims and reject invented events, identity, intent and links', () => withLink(async () => {
  const db = setup(false)
  const lead = { company: 'Acme', name: 'Pat', signal: 'unchecked private signal', source_url: 'https://news.example/unchecked' }
  const booking = 'https://cal.example/15'
  try {
    for (const bad of ['Congratulations on the raise!', 'You need a bigger team.', 'You posted new positions.', 'https://news.example/unchecked', 'I run Dazl.', 'Your funding round was impressive.']) {
      const { calls, fetchImpl } = link(`Hi Pat, ${bad} Would a call help? ${booking}`)
      assert.equal(await llmFollowupText(db, 'A', 0, lead, 'Dazl', booking, { master, fetchImpl }), null, bad)
      const prompt = String(calls.find(c => c.url === LINK)!.body!.prompt)
      assert.doesNotMatch(prompt, /unchecked|news\.example|\bdazl\b/i)
      assert.match(prompt, /Do not mention events/)
    }
    const wrongName = link('Hi Alex, would a quick call make sense?')
    assert.equal(await llmFollowupText(db, 'A', 0, lead, 'Dazl', null, { master, fetchImpl: wrongName.fetchImpl }), null)
  } finally { db.close() }
}))

test('#2258 cold rewrites stay with their original workspace, recipient and consent, including while awaiting the model', () => withLink(async () => {
  const { migrateSequences, createSequence, draftSequenceSteps } = await import('../lib/outreach/sequences.ts')
  for (const mode of ['orphan', 'workspace', 'recipient', 'suppressed', 'unsupported', 'unavailable']) {
    const db = setup(false)
    try {
      migrateSequences(db)
      const id = createDraft(db, 'A', 'l1', 'Dazl')
      const seq = createSequence(db, 'A', id)
      const read = () => db.prepare('SELECT body FROM sequence_steps WHERE sequence_id = ? AND step > 1 ORDER BY step').pluck().all(seq) as string[]
      const before = read()
      for (const body of before) assert.doesNotMatch(body, /hiring AEs|https?:|\bdazl\b/i)
      if (mode === 'orphan') db.prepare("UPDATE scan_jobs SET user_id = 'B'").run()
      const { calls, fetchImpl } = link(mode === 'unsupported' ? 'Hi Pat, congratulations on your funding!' : 'Hi Pat, is a short call useful?', mode === 'unavailable' ? { status: 502 } : {})
      await draftSequenceSteps(db, 'A', seq, 'Dazl', { master, fetchImpl: async (input, init) => {
        if (String(input) === LINK) {
          if (mode === 'workspace') db.prepare("UPDATE scan_jobs SET user_id = 'B'").run()
          if (mode === 'recipient') db.prepare("UPDATE outreach_messages SET to_email = 'other@acme.com'").run()
          if (mode === 'suppressed') db.prepare("INSERT INTO suppressions (tenant_id, email, reason) VALUES ('B', 'pat@acme.com', 'unsubscribe')").run()
        }
        return fetchImpl(input, init)
      } })
      const prompts = calls.filter(c => c.url === LINK)
      assert.equal(prompts.length, mode === 'orphan' ? 0 : ['unsupported', 'unavailable'].includes(mode) ? 2 : 1, mode)
      for (const call of prompts) assert.doesNotMatch(String(call.body!.prompt), /hiring AEs|n\.com\/a|\bdazl\b/i)
      assert.deepEqual(read(), before, mode)
    } finally { db.close() }
  }
}))
