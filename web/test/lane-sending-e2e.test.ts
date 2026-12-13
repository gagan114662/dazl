// Lane SENDING: the owner's definition of done, driven end to end through the real functions with an injected
// Gmail (no network, no real address): a reviewed email goes out from the connected mailbox, exactly two
// follow-ups go out on schedule when nobody replies, a reply is detected, stops the sequence and shows in the
// inbox with its lead, and none of it is visible to another workspace. Also the two states production is in
// today: a send-only Gmail connection (#1603) cannot run a sequence, and a sequence the user stopped must not
// trap its first email.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { migrateAutopilot, enable, CONSENT_VERSION, ATTESTATIONS } from '../lib/outreach/autopilot.ts'
import { migrateLedger } from '../lib/outreach/ledger.ts'
import { migrateReplies, acceptReadConsent } from '../lib/outreach/replies.ts'
import { completeOAuth, startOAuth, GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE } from '../lib/gmail/oauth.ts'
import { approve, saveSettings, sendMessage } from '../lib/outreach/service.ts'
import { migrateSequences, createSequence, approveSequence, draftSequenceSteps, runSequences, sequenceStatusByLead, GAPS_S, MAX_STEPS } from '../lib/outreach/sequences.ts'
import { inboxPage, threadMessages } from '../lib/outreach/inbox.ts'
import { sqliteDb } from '../lib/db/client.ts'

const NOW = 1_800_000_000, DAY = 86400
const master = randomBytes(32)
const env = { GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret', PUBLIC_BASE_URL: 'https://app.test' }
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status })
const idToken = (email: string) => 'x.' + Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url') + '.y'

async function connect(db: Database.Database, tenant: string, scope: string) {
  const state = new URL(startOAuth(db, tenant, { env, now: NOW })).searchParams.get('state')!
  await completeOAuth(db, tenant, 'c', state, { env, master, now: NOW, fetchImpl: async () => json({ refresh_token: 'test-token', scope, id_token: idToken(`me@${tenant.toLowerCase()}-seller.example`) }) })
}

async function setup(scopeA = `${GMAIL_SEND_SCOPE} ${GMAIL_READ_SCOPE}`) {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db); migrateSequences(db)
  for (const [tenant, scope] of [['A', scopeA], ['B', `${GMAIL_SEND_SCOPE} ${GMAIL_READ_SCOPE}`]] as const) {
    await connect(db, tenant, scope)
    saveSettings(db, tenant, { sender_name: 'Pat Smith', postal_address: '1 King St W, Toronto ON M5H 1A1, Canada' })
    enable(db, tenant, { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 25 })
    acceptReadConsent(db, tenant)
  }
  return db
}

function addDraft(db: Database.Database, tenant = 'A', email = 'lead@buyer.example', company = 'Buyer Co') {
  const job = createJob(db, tenant, { business_name: 'Seller', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?,?,?,?,?,?,?,?)')
    .run(lead, job, company, email, 'Hiring roofers', 'https://buyer.example/jobs', `${company} is hiring roofers`, 90)
  db.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review' WHERE id=?").run(lead)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, ?, ?, ?, 'A quick question', 'This is a draft message for review.')").run(mid, tenant, lead, email)
  return { lead, mid }
}

// A fake Gmail: the token endpoint, one thread (optionally holding a reply) and an empty delivery-notice search.
function gmail(thread = 'thread-1') {
  const sent: string[] = []
  const box: { reply: { text: string; at: number } | null } = { reply: null }
  const fetchImpl = (async (u: unknown) => {
    const url = String(u)
    if (url.includes('oauth2')) return json({ access_token: 'access' })
    if (url.includes('/threads/')) return json({ messages: box.reply ? [{ id: 'reply-1', threadId: thread, internalDate: String(box.reply.at * 1000), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Lee Buyer <lead@buyer.example>' }], body: { data: Buffer.from(box.reply.text).toString('base64url') } } }] : [] })
    if (url.includes('messages?q=')) return json({ messages: [] })
    return json({}, 404)
  }) as unknown as typeof fetch
  const sendFn = (async (_t: string, raw: string) => { sent.push(Buffer.from(raw, 'base64url').toString('utf8')); return { id: `gm${sent.length}`, threadId: thread } }) as never
  return { sent, box, deps: { fetchImpl, sendFn, env, master, baseUrl: 'https://app.test', flags: { SEQUENCES_ENABLED: '1' } } }
}

async function sendFirst(db: Database.Database, g: ReturnType<typeof gmail>, tenant = 'A') {
  const { lead, mid } = addDraft(db, tenant)
  const seq = createSequence(db, tenant, mid)
  approveSequence(db, tenant, seq, (id) => approve(db, tenant, id, true), NOW)
  assert.equal(await sendMessage(db, tenant, mid, { ...g.deps, now: NOW }), 'sent')
  return { lead, mid, seq }
}
const tick = (db: Database.Database, g: ReturnType<typeof gmail>, at: number, tenant = 'A') => runSequences(db, tenant, 'Seller', { ...g.deps, now: at })

test('no reply: exactly two follow-ups go out, at +3 and +7 days from the first email and never a second early', async () => {
  const db = await setup(), g = gmail()
  const { lead } = await sendFirst(db, g)
  assert.equal(MAX_STEPS - 1, 2, 'a sequence is the first email plus two follow-ups')
  assert.equal((await tick(db, g, NOW + 60)).started, 1)
  assert.equal(sequenceStatusByLead(db, 'A').get(lead)!.next_due_at, NOW + GAPS_S[1], 'the first follow-up is scheduled 3 days after the send')
  assert.equal((await tick(db, g, NOW + 3 * DAY - 1)).sent, 0, 'one second early sends nothing')
  assert.equal(g.sent.length, 1)
  assert.equal((await tick(db, g, NOW + 3 * DAY)).sent, 1)
  assert.equal((await tick(db, g, NOW + 3 * DAY + 600)).sent, 0, 'the same follow-up is never sent twice')
  assert.equal(sequenceStatusByLead(db, 'A').get(lead)!.next_due_at, NOW + GAPS_S[2])
  assert.equal((await tick(db, g, NOW + 7 * DAY - 1)).sent, 0)
  assert.equal((await tick(db, g, NOW + 7 * DAY)).sent, 1)
  assert.equal((await tick(db, g, NOW + 30 * DAY)).sent, 0, 'there is no third follow-up')
  assert.equal(g.sent.length, 3, 'first email + 2 follow-ups, nothing else')
  for (const raw of g.sent.slice(1)) {
    assert.match(raw, /^To: lead@buyer\.example$/m)
    assert.match(raw, /^In-Reply-To: <dazl\.[a-f0-9]{24}@a-seller\.example>$/m, 'a follow-up is a reply in the first email\'s thread')
    assert.match(raw, /^List-Unsubscribe: <https:\/\/app\.test\/api\/unsubscribe\?t=/m)
  }
  assert.equal(sequenceStatusByLead(db, 'A').get(lead)!.status, 'done')
})

test('a reply after the first follow-up stops the second, and the inbox shows it under its lead, to its own workspace only', async () => {
  const db = await setup(), g = gmail()
  const { lead } = await sendFirst(db, g)
  await tick(db, g, NOW + 60)
  assert.equal((await tick(db, g, NOW + 3 * DAY)).sent, 1)
  g.box.reply = { text: 'Thanks for the note. Can you send pricing?', at: NOW + 4 * DAY }
  assert.equal((await tick(db, g, NOW + 7 * DAY)).sent, 0, 'the reply is read before anything is sent')
  assert.equal((await tick(db, g, NOW + 8 * DAY)).sent, 0)
  assert.equal(g.sent.length, 2, 'the second follow-up never left')
  const st = sequenceStatusByLead(db, 'A').get(lead)!
  assert.deepEqual([st.status, st.stop_reason, st.next_due_at], ['replied', 'Replied', null])

  const page = await inboxPage(sqliteDb(db), 'A', {})
  assert.equal(page.threads.length, 1)
  assert.deepEqual([page.threads[0].lead_id, page.threads[0].company, page.threads[0].from_email, page.threads[0].needs_owner], [lead, 'Buyer Co', 'lead@buyer.example', true])
  assert.match(page.threads[0].excerpt, /send pricing/)
  // the conversation: the first email, the follow-up that was sent, then their reply - in that order
  const msgs = await threadMessages(sqliteDb(db), 'A', 'thread-1')
  assert.deepEqual(msgs.map(m => [m.dir, m.kind]), [['out', 'original'], ['out', 'followup'], ['in', 'reply']])
  assert.equal(msgs[1].at, NOW + 3 * DAY)
  assert.equal(msgs[1].subject, 'Follow-up 1')
  assert.doesNotMatch(JSON.stringify(msgs), /approved_hash|sequence_id|gm\d/, 'no stored internals in the thread view')

  // the other workspace: nothing of A's, by list or by guessing the thread id
  assert.equal((await inboxPage(sqliteDb(db), 'B', {})).threads.length, 0)
  assert.deepEqual(await threadMessages(sqliteDb(db), 'B', 'thread-1'), [])
})

test('an automatic out-of-office does not stop the follow-ups', async () => {
  const db = await setup(), g = gmail()
  await sendFirst(db, g)
  await tick(db, g, NOW + 60)
  g.box.reply = { text: '', at: NOW + DAY }
  // marked by its header, as mail servers mark it
  const inner = g.deps.fetchImpl
  g.deps.fetchImpl = (async (u: unknown) => String(u).includes('/threads/')
    ? json({ messages: [{ id: 'ooo-1', threadId: 'thread-1', internalDate: String((NOW + DAY) * 1000), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'lead@buyer.example' }, { name: 'Auto-Submitted', value: 'auto-replied' }, { name: 'Subject', value: 'Out of office' }], body: { data: Buffer.from('I am away until Monday.').toString('base64url') } } }] })
    : inner(u as never)) as unknown as typeof fetch
  assert.equal((await tick(db, g, NOW + 3 * DAY)).sent, 1)
})

test('send-only Gmail (what every new connection is): the first email sends, but no sequence can be approved or run', async () => {
  const db = await setup(GMAIL_SEND_SCOPE), g = gmail()
  const { mid } = addDraft(db)
  const seq = createSequence(db, 'A', mid)
  assert.throws(() => approveSequence(db, 'A', seq, (id) => approve(db, 'A', id, true), NOW), /reading_not_enabled/)
  assert.equal(g.sent.length, 0)
  // force an approved set the way an account connected before #1603 would hold one, then lose the read grant
  const db2 = await setup(), g2 = gmail()
  await sendFirst(db2, g2)
  db2.prepare("UPDATE gmail_accounts SET read_granted = 0 WHERE tenant_id = 'A'").run()
  const r = await tick(db2, g2, NOW + 3 * DAY)
  assert.deepEqual([r.sent, r.stopped], [0, 'reading_not_enabled'])
  assert.equal(g2.sent.length, 1, 'no follow-up leaves a mailbox dazl cannot read replies in')
})

test('a sequence the user stopped does not trap its first email: it can still be approved and sent on its own', async () => {
  const db = await setup(GMAIL_SEND_SCOPE), g = gmail()
  const { mid } = addDraft(db)
  const seq = createSequence(db, 'A', mid)
  // while the set is a live draft the single approval is refused (approve the set, or stop it)
  assert.throws(() => approve(db, 'A', mid), /approve_sequence_set/)
  db.prepare("UPDATE sequences SET status = 'stopped', stop_reason = 'user_stopped' WHERE id = ? AND tenant_id = 'A'").run(seq) // the route's stop
  approve(db, 'A', mid)
  assert.equal(await sendMessage(db, 'A', mid, { ...g.deps, now: NOW }), 'sent')
  assert.equal(g.sent.length, 1)
  // and the stopped set stays stopped: nothing follows it
  db.prepare("UPDATE gmail_accounts SET read_granted = 1 WHERE tenant_id = 'A'").run()
  assert.equal((await tick(db, g, NOW + 30 * DAY)).sent, 0)
  assert.equal(g.sent.length, 1)
})

test('an approved set that was NOT stopped still refuses a first email whose set changed (the guard the fix must keep)', async () => {
  const db = await setup(), g = gmail()
  const { mid } = addDraft(db)
  const seq = createSequence(db, 'A', mid)
  approveSequence(db, 'A', seq, (id) => approve(db, 'A', id, true), NOW)
  db.prepare("UPDATE sequence_steps SET body = 'Words nobody approved, slipped in later.' WHERE tenant_id = 'A' AND sequence_id = ? AND step = 2").run(seq)
  await assert.rejects(sendMessage(db, 'A', mid, { ...g.deps, now: NOW }), /changed_since_approval/)
  assert.equal(g.sent.length, 0)
})

test("follow-up words are never drafted from a lead outside the sequence's own workspace", async () => {
  const db = await setup()
  const mine = addDraft(db, 'A'), theirs = addDraft(db, 'B', 'ceo@secret.example', 'Secret Rival Ltd')
  const seq = createSequence(db, 'A', mine.mid)
  db.prepare("UPDATE sequences SET lead_id = ? WHERE id = ? AND tenant_id = 'A'").run(theirs.lead, seq) // a corrupted pointer
  await assert.rejects(draftSequenceSteps(db, 'A', seq, 'Seller', { master }), /lead_missing/)
  const bodies = (db.prepare("SELECT body FROM sequence_steps WHERE tenant_id = 'A' AND sequence_id = ?").all(seq) as { body: string }[]).map(r => r.body).join('\n')
  assert.doesNotMatch(bodies, /Secret Rival/)
})
