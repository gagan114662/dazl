// The send gate (lib/outreach/send-gate.ts) is the one list of rules every sending step asks before an email can leave.
// Intent: a rule added to that list in one place refuses every step, with no edit to any step. Before it, a new hold was
// added at each step by hand, and the step that was missed kept sending (#2359: a rejected mailbox still got approval and
// dispatch). The steps covered are drafting, approval, sending (Gmail and an app-password mailbox), copying out and
// recording a copied email, its copied follow-up, automatic follow-ups, sequence steps, enrolment in the automatic
// sequence, reopening a warm thread, autopilot's first touches and its drain of first touches held for later. Each step
// also has a control run that sends with the rule quiet, so a refusal is the rule's.
// Real SQLite stores, injected token and transport functions; no provider is contacted and no email leaves.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { seedOffers } from './helpers/seed-offer.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateSmtpMailboxes, saveSmtpMailbox } from '../lib/email/smtp-store.ts'
import { completeOAuth, GMAIL_READ_SCOPE, startOAuth } from '../lib/gmail/oauth.ts'
import { createJob, migrateScan } from '../lib/scan/store.ts'
import { approve, approveBlockReason, copyOutBlockReason, createDraft, markSentManually, OutreachError, saveSettings, sendBlockReason, sendMessage, suppress, type Deps } from '../lib/outreach/service.ts'
import { ATTESTATIONS, CONSENT_VERSION, drainFirstTouch, enable, migrateAutopilot, offerHashFor, runAutopilot } from '../lib/outreach/autopilot.ts'
import { manualFollowup, markFollowupSentManually } from '../lib/outreach/copy-out.ts'
import { runFollowups, setFollowups } from '../lib/outreach/followups.ts'
import { migrateLedger } from '../lib/outreach/ledger.ts'
import { createReopenDraft, migrateReopen, sendReopen } from '../lib/outreach/reopen.ts'
import { acceptReadConsent, migrateReplies, syncReplies } from '../lib/outreach/replies.ts'
import { assertYes, handOff, HandoffRefused, mayEmail, RULES, type Rule, type Who } from '../lib/outreach/send-gate.ts'
import { acceptAutoSequencePolicy, approveSequence, AUTO_SEQUENCE_POLICY, createSequence, enrollColdSequence, GAPS_S, migrateSequences, runSequences, SequenceError } from '../lib/outreach/sequences.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'

const NOW = 1_800_000_000
const DAY = 86400
const master = randomBytes(32)
const env = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'cs', PUBLIC_BASE_URL: 'https://app.test' }
const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send'
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status })
const idToken = (email: string) => 'x.' + Buffer.from(JSON.stringify({ email, email_verified: true })).toString('base64url') + '.y'
const REFUSED = 'new_rule_refused'
const refusedBy = (e: unknown) => (e instanceof OutreachError || e instanceof SequenceError) && e.code === REFUSED

// The new rule: one entry pushed onto the gate's list, named in no checkpoint, refusing the addresses the test names.
function newRule(t: TestContext) {
  const refused = new Set<string>()
  const rule: Rule = { id: 'new_rule', check: (_db, who) => refused.has(who.to.toLowerCase()) ? REFUSED : null }
  RULES.push(rule)
  t.after(() => { RULES.splice(RULES.indexOf(rule), 1) })
  return { on: (to: string) => { refused.add(to.toLowerCase()) }, off: (to: string) => { refused.delete(to.toLowerCase()) } }
}

function stores(): Database.Database {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db); migrateSequences(db); migrateReopen(db)
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT INTO users (id) VALUES ('A')")
  migrateSmtpMailboxes(db)
  saveSettings(db, 'A', { sender_name: 'Pat Smith', postal_address: '100 Example Road, Suite 2, Exampletown EX 00000' })
  return db
}
async function connectGmail(db: Database.Database, read = true) {
  const state = new URL(startOAuth(db, 'A', { env, now: NOW })).searchParams.get('state')!
  await completeOAuth(db, 'A', 'c', state, { env, master, now: NOW, fetchImpl: (async () => json({ refresh_token: 'rt', scope: `${SEND_SCOPE}${read ? ' ' + GMAIL_READ_SCOPE : ''}`, id_token: idToken('me@seller.example') })) as unknown as typeof fetch })
  if (read) acceptReadConsent(db, 'A')
}
function addLead(db: Database.Database, contact: string, jobStatus: 'running' | 'done' = 'running') {
  const job = createJob(db, 'A', { business_name: 'Seller', industry: 'x', location: 'y' })
  // A manual draft needs the seller's offer on the play; autopilot reads the seeded offers instead.
  db.prepare("UPDATE scan_jobs SET status = 'running', offer = ? WHERE id = ?").run(jobStatus === 'running' ? 'We schedule roofing crews' : null, job)
  const lead = randomBytes(12).toString('hex')
  db.prepare('INSERT INTO leads (id, scan_job_id, company, name, contact, signal, source_url, evidence_excerpt, confidence, score, human_confirmed_at, human_confirmed_from) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(lead, job, 'Co ' + lead.slice(0, 4), 'Jordan Lee', contact, 'Hiring roofers', 'https://co.example/jobs', 'Co is hiring roofers', 90, 80, NOW, 'test_review')
  if (jobStatus === 'done') db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job)
  return lead
}
const message = (db: Database.Database, id: string) =>
  db.prepare('SELECT status, claimed_at, sent_at, error FROM outreach_messages WHERE id = ?').get(id) as { status: string; claimed_at: number | null; sent_at: number | null; error: string | null }
function gmailSend(fetchImpl?: typeof fetch) {
  const sent: string[] = []
  const d: Deps = { env, master, now: NOW, baseUrl: 'https://app.test',
    fetchImpl: fetchImpl ?? ((async (url: string) => String(url).includes('oauth2') ? json({ access_token: 'at' }) : json({ messages: [] })) as unknown as typeof fetch),
    sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'g' + sent.length, threadId: 'thread-' + sent.length } }) as never }
  return { sent, d }
}

test('a new rule refuses drafting, approval and the send, with nothing handed to Gmail; quiet, the same email sends', async t => {
  const rule = newRule(t), db = stores(); await connectGmail(db)
  const to = 'buyer@co.example', lead = addLead(db, to)
  rule.on(to)
  assert.throws(() => createDraft(db, 'A', lead, 'Seller', { manual: true }), refusedBy, 'drafting')
  rule.off(to)
  const id = createDraft(db, 'A', lead, 'Seller', { manual: true })
  rule.on(to)
  assert.equal(approveBlockReason(db, 'A', id), REFUSED)
  assert.throws(() => approve(db, 'A', id), refusedBy, 'approval')
  assert.equal(message(db, id).status, 'draft')
  rule.off(to)
  approve(db, 'A', id)
  rule.on(to)
  const { sent, d } = gmailSend()
  assert.equal(sendBlockReason(db, 'A', id, { now: NOW }), REFUSED)
  await assert.rejects(sendMessage(db, 'A', id, d), refusedBy, 'sending')
  assert.deepEqual(sent, [])
  assert.equal(message(db, id).sent_at, null)
  rule.off(to)
  assert.equal(await sendMessage(db, 'A', id, d), 'sent')
  assert.equal(sent.length, 1)
})

test('a new rule that turns true during the Gmail token refresh is refused at the handoff; the claim is released', async t => {
  const rule = newRule(t), db = stores(); await connectGmail(db)
  const to = 'buyer@co.example', lead = addLead(db, to)
  const id = createDraft(db, 'A', lead, 'Seller', { manual: true })
  approve(db, 'A', id)
  const { sent, d } = gmailSend((async (url: string) => {
    if (String(url).includes('oauth2')) { rule.on(to); return json({ access_token: 'at' }) }
    return json({ messages: [] })
  }) as unknown as typeof fetch)
  await assert.rejects(sendMessage(db, 'A', id, d), refusedBy)
  assert.deepEqual(sent, [])
  assert.deepEqual(message(db, id), { status: 'approved', claimed_at: null, sent_at: null, error: REFUSED })
})

test('a new rule that turns true during the app-password mailbox lookup is refused before the relay gets the message', async t => {
  const rule = newRule(t), db = stores()
  await saveSmtpMailbox(sqliteDb(db), 'A', { host: 'smtp.seller.example', port: 465, username: 'pat@seller.example', password: 'local-test-only' }, master)
  const to = 'buyer@co.example', lead = addLead(db, to)
  const id = createDraft(db, 'A', lead, 'Seller', { manual: true })
  approve(db, 'A', id)
  let turnOn = true
  const handoffs: string[] = []
  const d: Deps = { master, now: NOW, baseUrl: 'https://app.test', smtp: {
    lookup: async () => { if (turnOn) rule.on(to); return [{ address: '8.8.8.8', family: 4 }] },
    connect: () => ({
      sendMail: async m => { handoffs.push(m.envelope.to); return { accepted: [m.envelope.to], messageId: '<relay@seller.example>' } },
      close: () => {},
    }),
  } }
  await assert.rejects(sendMessage(db, 'A', id, d), refusedBy)
  assert.deepEqual(handoffs, [])
  assert.deepEqual(message(db, id), { status: 'approved', claimed_at: null, sent_at: null, error: REFUSED })
  turnOn = false; rule.off(to)
  assert.equal(await sendMessage(db, 'A', id, d), 'sent')
  assert.deepEqual(handoffs, [to])
})

test('a new rule refuses copying out an approved email, recording it as sent, and its copied follow-up', async t => {
  const rule = newRule(t), db = stores()
  const to = 'buyer@co.example', lead = addLead(db, to)
  const id = createDraft(db, 'A', lead, 'Seller', { manual: true })
  approve(db, 'A', id, false, { copyOut: true })
  const wordsRev = (db.prepare('SELECT words_rev FROM outreach_messages WHERE id = ?').get(id) as { words_rev: number }).words_rev
  rule.on(to)
  assert.equal(copyOutBlockReason(db, 'A', id, { now: NOW }), REFUSED)
  await assert.rejects(markSentManually(db, 'A', id, { wordsRev, now: NOW }), refusedBy, 'recording the copied email')
  rule.off(to)
  assert.equal(await markSentManually(db, 'A', id, { wordsRev, now: NOW }), 'recorded')
  const due = NOW + GAPS_S[1]
  assert.equal(manualFollowup(db, 'A', id, { master, now: due })?.state, 'ready')
  rule.on(to)
  assert.deepEqual(manualFollowup(db, 'A', id, { master, now: due }), { state: 'held', reason: REFUSED })
  await assert.rejects(markFollowupSentManually(db, 'A', id, { now: due }), refusedBy, 'recording the copied follow-up')
  rule.off(to)
  assert.equal(await markFollowupSentManually(db, 'A', id, { now: due }), 'recorded')
})

// A warm thread: one email sent four days ago and an interested reply, so a follow-up is due.
async function warmThread(db: Database.Database, to: string) {
  const lead = addLead(db, to), mid = randomBytes(12).toString('hex'), sentAt = NOW - 4 * DAY
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, claimed_at, gmail_id, thread_id) VALUES (?, 'A', ?, ?, 'Quick question', 'bodybodybodybodybodybody', 'sent', ?, ?, ?, ?)")
    .run(mid, lead, to, sentAt, sentAt, 'g-' + mid, 't-' + mid)
  const reply = { id: 'r' + mid, threadId: 't-' + mid, internalDate: String(sentAt * 1000), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: to }], body: { data: Buffer.from('Interested, tell me more').toString('base64url') } } }
  await syncReplies(db, 'A', { env, master, now: NOW, fetchImpl: gmailThreads({ ['t-' + mid]: [reply] }) })
}
function gmailThreads(threads: Record<string, unknown[]>, onToken?: () => void) {
  return (async (url: string) => {
    const u = String(url)
    if (u.includes('oauth2')) { onToken?.(); return json({ access_token: 'at' }) }
    const m = u.match(/threads\/([^?]+)/); if (m) return json({ messages: threads[m[1]] ?? [] })
    if (u.includes('messages?q=')) return json({ messages: [] })
    return json({}, 404)
  }) as unknown as typeof fetch
}

for (const when of ['before the run', 'during the token refresh', 'never'] as const) {
  test(`automatic follow-up, new rule refusing ${when}: ${when === 'never' ? 'sends' : 'nothing sent, no claim left'}`, async t => {
    const rule = newRule(t), db = stores(); await connectGmail(db)
    enable(db, 'A', { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 5 })
    const to = 'buyer@co.example'
    await warmThread(db, to)
    setFollowups(db, 'A', true)
    if (when === 'before the run') rule.on(to)
    const { sent, d } = gmailSend(gmailThreads({}, when === 'during the token refresh' ? () => rule.on(to) : undefined))
    const r = await runFollowups(db, 'A', 'Seller', { ...d, flags: { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1' } })
    const rows = (db.prepare('SELECT count(*) AS n FROM followup_messages').get() as { n: number }).n
    if (when === 'never') { assert.equal(r.sent, 1); assert.equal(sent.length, 1); return }
    assert.equal(r.sent, 0); assert.deepEqual(sent, [])
    assert.equal(rows, 0, 'no follow-up recorded or left claimed')
  })
}

// A sequence whose first email went out; step 2 is due three days later.
async function startedSequence(db: Database.Database, to: string) {
  const lead = addLead(db, to), mid = randomBytes(12).toString('hex')
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, 'A', ?, ?, 'A quick question', 'This is a draft message for review.')").run(mid, lead, to)
  const seq = createSequence(db, 'A', mid)
  approveSequence(db, 'A', seq, id => approve(db, 'A', id, true), NOW)
  const first = gmailSend()
  await sendMessage(db, 'A', mid, first.d)
  return { lead, mid, seq }
}
const sequenceRun = (fetchImpl: typeof fetch) => {
  const { sent, d } = gmailSend(fetchImpl)
  return { sent, d: { ...d, now: NOW + 3 * DAY, flags: { SEQUENCES_ENABLED: '1' } } }
}

test('a new rule refuses creating and approving a sequence', async t => {
  const rule = newRule(t), db = stores(); await connectGmail(db)
  const to = 'buyer@co.example', lead = addLead(db, to), mid = randomBytes(12).toString('hex')
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, 'A', ?, ?, 'A quick question', 'This is a draft message for review.')").run(mid, lead, to)
  rule.on(to)
  assert.throws(() => createSequence(db, 'A', mid), refusedBy, 'creating')
  rule.off(to)
  const seq = createSequence(db, 'A', mid)
  rule.on(to)
  assert.throws(() => approveSequence(db, 'A', seq, id => approve(db, 'A', id, true), NOW), refusedBy, 'approving')
  assert.equal((db.prepare('SELECT status FROM sequences WHERE id = ?').get(seq) as { status: string }).status, 'draft')
  rule.off(to)
  approveSequence(db, 'A', seq, id => approve(db, 'A', id, true), NOW)
  assert.equal((db.prepare('SELECT status FROM sequences WHERE id = ?').get(seq) as { status: string }).status, 'approved')
})

test('a new rule refuses enrolling a sent first touch in the automatic sequence; quiet, the other enrols', async t => {
  const rule = newRule(t), db = stores(); await connectGmail(db)
  acceptAutoSequencePolicy(db, 'A', AUTO_SEQUENCE_POLICY, NOW)
  const firstTouch = (to: string) => {
    const lead = addLead(db, to, 'done'), id = randomBytes(12).toString('hex')
    db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, claimed_at, gmail_id, thread_id) VALUES (?, 'A', ?, ?, 'A quick question', 'This is the sent first touch.', 'sent', ?, ?, ?, ?)")
      .run(id, lead, to, NOW, NOW, 'g-' + id, 't-' + id)
    return id
  }
  const refused = 'buyer@one.example', quiet = 'buyer@two.example'
  rule.on(refused)
  assert.equal(enrollColdSequence(db, 'A', firstTouch(refused), { now: NOW }), null)
  assert.ok(enrollColdSequence(db, 'A', firstTouch(quiet), { now: NOW }))
  assert.deepEqual(db.prepare('SELECT to_email FROM sequences').pluck().all(), [quiet])
})

for (const when of ['before the run', 'during the token refresh', 'never'] as const) {
  test(`sequence step 2, new rule refusing ${when}: ${when === 'never' ? 'sends' : 'not sent, the step stays approved'}`, async t => {
    const rule = newRule(t), db = stores(); await connectGmail(db)
    const to = 'buyer@co.example'
    await startedSequence(db, to)
    if (when === 'before the run') rule.on(to)
    let tokens = 0
    const { sent, d } = sequenceRun(gmailThreads({}, () => { if (when === 'during the token refresh' && ++tokens === 2) rule.on(to) }))
    const r = await runSequences(db, 'A', '', d)
    const step2 = db.prepare("SELECT status, claimed_at FROM sequence_steps WHERE tenant_id = 'A' AND step = 2").get() as { status: string; claimed_at: number | null }
    if (when === 'never') { assert.equal(r.sent, 1); assert.equal(sent.length, 1); assert.equal(step2.status, 'sent'); return }
    assert.equal(r.sent, 0); assert.deepEqual(sent, [])
    assert.deepEqual(step2, { status: 'approved', claimed_at: null })
  })
}

// A thread that went quiet 45 days ago after a positive reply, with a reopen draft for it.
async function quietThread(db: Database.Database, to: string) {
  const lead = addLead(db, to), tid = 'thread-' + lead.slice(0, 6)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at) VALUES (?, 'A', ?, ?, 'Quick question', 'Hi Jordan, body text here for the first mail.', 'sent', ?)").run('m-' + lead, lead, to, NOW - 50 * DAY)
  db.prepare('INSERT INTO followup_threads (tenant_id, thread_id, lead_id, to_email, root_message_id, last_activity_at, last_lead_reply_at, followups_sent, stopped) VALUES (?, ?, ?, ?, ?, ?, ?, 2, NULL)').run('A', tid, lead, to, 'root@x', NOW - 45 * DAY, NOW - 45 * DAY)
  db.prepare("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, lead_id, from_email, excerpt, classification, received_at) VALUES (?, 'A', ?, ?, ?, 'sounds interesting', 'positive', ?)").run('in-' + lead, tid, lead, to, NOW - 45 * DAY)
  return tid
}

test('a new rule refuses drafting a reopen', async t => {
  const rule = newRule(t), db = stores(); await connectGmail(db)
  const to = 'buyer@co.example', tid = await quietThread(db, to)
  rule.on(to)
  assert.throws(() => createReopenDraft(db, 'A', tid, 'Seller'), refusedBy)
  assert.equal(db.prepare('SELECT count(*) FROM reopen_messages').pluck().get(), 0)
})

for (const when of ['before the send', 'during the token refresh', 'never'] as const) {
  test(`reopen, new rule refusing ${when}: ${when === 'never' ? 'sends' : 'refused, the reopen stays a draft'}`, async t => {
    const rule = newRule(t), db = stores(); await connectGmail(db, false)
    const to = 'buyer@co.example', tid = await quietThread(db, to)
    createReopenDraft(db, 'A', tid, 'Seller')
    if (when === 'before the send') rule.on(to)
    const { sent, d } = gmailSend(((async () => { if (when === 'during the token refresh') rule.on(to); return json({ access_token: 'at' }) }) as unknown as typeof fetch))
    const status = () => db.prepare('SELECT status FROM reopen_messages WHERE thread_id = ?').pluck().get(tid)
    if (when === 'never') { await sendReopen(db, 'A', tid, d); assert.equal(sent.length, 1); return }
    await assert.rejects(sendReopen(db, 'A', tid, d), refusedBy)
    assert.deepEqual(sent, [])
    assert.equal(status(), 'draft')
  })
}

// Autopilot past its warm-up: two earlier sends the user approved, outside every cap window.
async function autopilotOn(db: Database.Database, cap: number) {
  seedOffers(db)
  await connectGmail(db, false)
  enable(db, 'A', { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: cap })
  for (const n of [1, 2]) db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, claimed_at) VALUES (?, 'A', ?, ?, 's', 'bodybodybodybodybodybody', 'sent', ?, ?)").run(`warm${n}`.padEnd(24, '0'), 'x' + n, `earlier${n}@z.example`, NOW - 9e5, NOW - 9e5)
}
const autopilotRun = (now: number) => {
  const { sent, d } = gmailSend()
  return { sent, d: { ...d, now, flags: { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1', AUTOPILOT_WARMUP: '2' } } }
}
const toOf = (raw: string) => Buffer.from(raw, 'base64url').toString().match(/^To: (.+)$/m)?.[1]
const skippedFor = (db: Database.Database, lead: string) => db.prepare("SELECT detail FROM autopilot_audit WHERE action = 'skipped' AND lead_id = ?").pluck().all(lead)

test('a new rule refuses autopilot first touches, both a new one and one held for the next day', async t => {
  const rule = newRule(t), db = stores(); await autopilotOn(db, 1)
  const first = 'first@one.example', next = 'next@two.example', refused = 'refused@three.example'
  const leads = Object.fromEntries([first, next, refused].map(to => [to, addLead(db, to, 'done')]))
  rule.on(refused)
  const today = autopilotRun(NOW)
  const r1 = await runAutopilot(db, 'A', 'Seller', today.d)
  assert.equal(r1.sent, 1)
  assert.equal(today.sent.length, 1)
  assert.equal(toOf(today.sent[0]), first)
  const heldNext = db.prepare("SELECT m.id FROM outreach_messages m JOIN autopilot_work w ON w.message_id = m.id WHERE m.to_email = ?").pluck().get(next)
  assert.ok(heldNext, 'the cap held the next first touch for tomorrow')
  rule.on(next)
  const tomorrow = autopilotRun(NOW + DAY + 1)
  const r2 = await runAutopilot(db, 'A', 'Seller', tomorrow.d)
  assert.equal(r2.sent, 0)
  assert.deepEqual(tomorrow.sent, [])
  assert.deepEqual(skippedFor(db, leads[next]), [REFUSED], 'the held first touch is skipped for the rule')
  assert.deepEqual(skippedFor(db, leads[refused]), [REFUSED], 'the new first touch is skipped for the rule')
  for (const to of [next, refused]) assert.equal(db.prepare("SELECT count(*) FROM outreach_messages WHERE to_email = ? AND status = 'sent'").pluck().get(to), 0, to)
})

test('a new rule refuses the drain of first touches held for later: the refused one is skipped, the other sends', async t => {
  const rule = newRule(t), db = stores(); await autopilotOn(db, 5)
  // A first touch drafted under the current consent and held at the daily cap until a minute ago.
  const held = (to: string) => {
    const lead = addLead(db, to, 'done'), id = randomBytes(12).toString('hex')
    db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, hold_reason, hold_until, hold_policy, offer_hash) VALUES (?, 'A', ?, ?, 's', 'bodybodybodybodybodybody', 'draft', 'daily_cap', ?, ?, ?)")
      .run(id, lead, to, NOW - 60, CONSENT_VERSION, offerHashFor(db, 'A', lead))
    return { lead, id }
  }
  const quiet = 'held@one.example', refused = 'held@two.example'
  held(quiet)
  const r = held(refused)
  rule.on(refused)
  const run = autopilotRun(NOW)
  const out = await drainFirstTouch(db, 'A', run.d)
  assert.equal(out.sent, 1)
  assert.deepEqual(run.sent.map(toOf), [quiet])
  assert.equal(message(db, r.id).status, 'skipped')
  assert.deepEqual(skippedFor(db, r.lead), [REFUSED])
})

test('the transport runs only with a fresh yes from a handoff checkpoint for the same recipient', async t => {
  const db = stores(); await connectGmail(db)
  t.after(() => db.close())
  const to = 'buyer@co.example', lead = addLead(db, to)
  const id = createDraft(db, 'A', lead, 'Seller', { manual: true })
  approve(db, 'A', id)
  const who: Who = { tenantId: 'A', leadId: lead, to, test: 0, now: NOW, excludeMessageId: id, message: { id, lead_id: lead, to_email: to, status: 'sending' } }
  const own = { sender: () => null, authority: () => null, words: () => null, stop_store: () => null, caller: () => null }
  let calls = 0
  const transport = async () => { calls++; return 'handed over' }
  const fresh = mayEmail(db, 'send.handoff', who, own)
  assert.ok(fresh.ok)
  assert.equal(await handOff(fresh.yes, who, transport), 'handed over')
  assert.equal(calls, 1)

  const other = mayEmail(db, 'send.handoff', who, own)
  assert.ok(other.ok)
  assert.throws(() => handOff(other.yes, { ...who, to: 'someone.else@co.example' }, transport), HandoffRefused, 'another recipient')
  assert.throws(() => handOff(other.yes, { ...who, leadId: 'another-lead' }, transport), HandoffRefused, 'another lead')

  const stale = mayEmail(db, 'send.handoff', who, own)
  assert.ok(stale.ok)
  await Promise.resolve()
  assert.throws(() => handOff(stale.yes, who, transport), HandoffRefused, 'a yes from before an await')

  const early = mayEmail(db, 'send', who)
  assert.ok(early.ok)
  assert.throws(() => handOff(early.yes, who, transport), HandoffRefused, 'a yes from a step that is not the handoff')
  assert.throws(() => assertYes(undefined, who), HandoffRefused, 'no yes at all')
  assert.equal(calls, 1)
})

// The re-open claim is that send's handoff: an opt-out saved by another process after the earlier check is read there too.
test('the re-open claim, which is its handoff, refuses a suppressed address', () => {
  const db = stores(), to = 'buyer@co.example', lead = addLead(db, to)
  suppress(db, 'A', to, 'unsubscribe')
  const v = mayEmail(db, 'reopen.claim', { tenantId: 'A', leadId: lead, to }, { draft: () => null })
  assert.equal(!v.ok && v.code, 'suppressed')
})
