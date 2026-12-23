import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { addEnrichment } from '../lib/connectors/store.ts'
import { completeOAuth, GMAIL_READ_SCOPE, startOAuth } from '../lib/gmail/oauth.ts'
import { ATTESTATIONS, CONSENT_VERSION, enable } from '../lib/outreach/autopilot.ts'
import { runFollowups, setFollowups } from '../lib/outreach/followups.ts'
import { acceptReadConsent } from '../lib/outreach/replies.ts'
import { createDraft, likelyRecipient, saveSettings, sendMessage, LIKELY_NEEDS_CLICK, OutreachError } from '../lib/outreach/service.ts'
import { createSequence, enrollColdSequence, runSequences, SequenceError } from '../lib/outreach/sequences.ts'
import { discoverLikelyReady, discoverState, discoverHeat, LIKELY_EMAIL_LABEL, LIKELY_READY_LABEL } from '../lib/discover/card.ts'

process.env.DAZL_MASTER_KEY = 'a'.repeat(64)
const team = 'https://northwind-dental.example/team', now = Math.floor(Date.now() / 1000)
const person = { connector: 'discover', kind: 'person', value: 'Dana Ruiz, Practice Owner', label: 'named on a public page', source_url: team }
const likely = { connector: 'discover', kind: 'likely_email', value: 'dana.ruiz@northwind-dental.example', label: LIKELY_EMAIL_LABEL, source_url: team }
const code = (fn: () => unknown) => { try { fn(); return 'created' } catch (e) { if (e instanceof OutreachError || e instanceof SequenceError) return e.code; throw e } }
function setup(rows: (typeof person)[]) {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, query, seller) VALUES ('j1', 'T', 'b', 'i', 'l', 'running', 'Dental clinics opening a new location', 'Clinic fit-out contractor')").run()
  const id = 'b'.repeat(24), day = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10)
  db.prepare("INSERT INTO leads (id, scan_job_id, name, company, signal, source_url, score, evidence_excerpt, event_date, date_status, confidence, fit, intent, why, source_kind, company_domain) VALUES (?, 'j1', 'Dana Ruiz', 'Northwind Dental', 'Opening a second clinic', 'https://news.example/northwind', 85, 'Northwind Dental will open its second clinic', ?, 'verified', 85, 4, 4, 'expanding', 'discover', 'northwind-dental.example')").run(id, day)
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = 'j1'").run()
  for (const r of rows) addEnrichment(db, 'T', id, { ...r, confidence: null, source_date: day, retrieved_at: now })
  return { db, id }
}

test('its own category: a likely email is never a verified ready lead, and says so', () => {
  // #2198 (owner decision): Ready needs a dated reason, so a fixture meant to be ready carries a recent page date
  const lead = { source_kind: 'discover', name: 'Dana Ruiz', company_domain: 'northwind-dental.example', fit: 4, intent: 3, signal: 'Opening a second clinic', why: 'Opening a second clinic', event_date: new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10), date_status: 'verified', review_reason: null, enrichments: [person, likely] }
  assert.equal(LIKELY_READY_LABEL, 'Ready, likely email (not verified)')
  assert.equal(discoverLikelyReady(lead as never), true)
  assert.equal(discoverState(lead as never), 'no_contact'); assert.equal(discoverHeat(lead as never), null, 'not counted with verified ready leads')
  assert.equal(discoverLikelyReady({ ...lead, enrichments: [person] } as never), false)
  assert.equal(discoverLikelyReady({ ...lead, review_reason: 'source_review_required' } as never), false, 'a lead held for review is not ready in any category')
  assert.equal(discoverLikelyReady({ ...lead, quarantined_at: 1 } as never), false)
  const ui = fs.readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
  assert.match(ui, /data-testid="draft-likely"/); assert.match(ui, /only ever send to it when you press Send yourself/)
})

test('only the person\'s explicit request drafts to a likely email; Approve, autopilot and calibration never do', () => {
  const { db, id } = setup([person, likely])
  assert.notEqual(code(() => createDraft(db, 'T', id, 'Fit-out Co')), 'created', 'an automatic draft')
  assert.notEqual(code(() => createDraft(db, 'T', id, 'Fit-out Co', { likely: true })), 'created', 'likely without a person asking')
  assert.equal(code(() => createDraft(db, 'T', id, 'Fit-out Co', { manual: true })), 'no_email_contact', 'the Approve button')
  assert.equal(code(() => createDraft(db, 'T', id, 'Fit-out Co', { manual: true, likely: true })), 'created')
  const m = db.prepare("SELECT id, to_email, status FROM outreach_messages WHERE tenant_id = 'T' AND lead_id = ?").get(id) as { id: string; to_email: string; status: string }
  assert.deepEqual([m.to_email, m.status], ['dana.ruiz@northwind-dental.example', 'draft'], 'a draft to review; nothing is sent')
  assert.equal(likelyRecipient(db, 'T', id, m.to_email), true)
  assert.equal(likelyRecipient(db, 'OTHER', id, m.to_email), false, 'another workspace reads nothing')
  assert.equal(code(() => createDraft(db, 'OTHER', id, 'x', { manual: true, likely: true })), 'not_found')
})

test('a shared inbox, another domain or a nameless address stored as likely is never drafted to', () => {
  for (const value of ['info@northwind-dental.example', 'dana.ruiz@elsewhere.example', 'zx81@northwind-dental.example']) {
    const { db, id } = setup([person, { ...likely, value }])
    assert.notEqual(code(() => createDraft(db, 'T', id, 'Fit-out Co', { manual: true, likely: true })), 'created', value)
  }
})

test('no automatic sender ever mails a likely email: autopilot, its drain, sequences and cold enrolment all refuse', async () => {
  const { db, id } = setup([person, likely])
  const mid = createDraft(db, 'T', id, 'Fit-out Co', { manual: true, likely: true })
  let sent = 0
  await assert.rejects(sendMessage(db, 'T', mid, { authorize: () => null, sendFn: (async () => { sent++; return { id: 'g', threadId: 't' } }) as never }), (e: unknown) => e instanceof OutreachError && e.code === LIKELY_NEEDS_CLICK)
  assert.equal(sent, 0)
  assert.equal(code(() => createSequence(db, 'T', mid)), LIKELY_NEEDS_CLICK, 'a timed sequence is never set up on it')
  db.prepare("UPDATE outreach_messages SET status = 'sent', sent_at = ?, gmail_id = 'g1', thread_id = 't1' WHERE id = ?").run(now, mid)
  assert.equal(enrollColdSequence(db, 'T', mid), null, 'no automatic follow-on after the person\'s own send')
})

const gmailEnv = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'cs', PUBLIC_BASE_URL: 'https://app.test' }
const master = randomBytes(32)
// The person's own send to a likely email, with Gmail connected for sending and reading, so the scheduled runners reach
// their checks for each lead. A warm reply or a running sequence on it stands for one that began before the address was
// stored as likely.
async function sentToLikely() {
  const { db, id } = setup([person, likely])
  const mid = createDraft(db, 'T', id, 'Fit-out Co', { manual: true, likely: true })
  db.prepare("UPDATE outreach_messages SET status = 'sent', sent_at = ?, claimed_at = ?, gmail_id = 'g1', thread_id = 't1' WHERE id = ?").run(now - 4 * 86400, now - 4 * 86400, mid)
  saveSettings(db, 'T', { sender_name: 'Pat Smith', postal_address: '100 Example Road, Suite 2, Exampletown EX 00000' })
  const state = new URL(startOAuth(db, 'T', { env: gmailEnv, now })).searchParams.get('state')!
  await completeOAuth(db, 'T', 'c', state, { env: gmailEnv, master, now, fetchImpl: (async () => new Response(JSON.stringify({ refresh_token: 'rt', scope: `https://www.googleapis.com/auth/gmail.send ${GMAIL_READ_SCOPE}`, id_token: 'x.' + Buffer.from(JSON.stringify({ email: 'me@fitout.example', email_verified: true })).toString('base64url') + '.y' }))) as unknown as typeof fetch })
  acceptReadConsent(db, 'T')
  const sent: string[] = []
  const gmail = { env: gmailEnv, master, now, baseUrl: 'https://app.test',
    fetchImpl: (async (u: unknown) => new Response(JSON.stringify(String(u).includes('oauth2') ? { access_token: 'at' } : { messages: [] }))) as unknown as typeof fetch,
    sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'g2', threadId: 't1' } }) as never }
  return { db, id, mid, sent, gmail }
}

test('the follow-up runner never mails a likely email after a reply: the thread is skipped for it', async () => {
  const { db, id, sent, gmail } = await sentToLikely()
  enable(db, 'T', { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 5 })
  setFollowups(db, 'T', true)
  db.prepare("INSERT INTO followup_threads (tenant_id, thread_id, lead_id, to_email, root_message_id, last_activity_at, last_lead_reply_at, followups_sent) VALUES ('T', 't1', ?, ?, 'root@x', ?, ?, 0)").run(id, likely.value, now - 4 * 86400, now - 4 * 86400)
  const r = await runFollowups(db, 'T', 'Fit-out Co', { ...gmail, flags: { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1' } })
  assert.deepEqual([r.sent, r.skipped, sent.length], [0, 1, 0])
  assert.deepEqual(db.prepare("SELECT detail FROM autopilot_audit WHERE action = 'followup_skipped' AND lead_id = ?").pluck().all(id), [LIKELY_NEEDS_CLICK])
})

test('the sequence runner never mails a likely email: a running sequence on it stops for that reason', async () => {
  const { db, id, mid, sent, gmail } = await sentToLikely()
  db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES ('s1', 'T', ?, ?, ?, 'active')").run(id, mid, likely.value)
  const r = await runSequences(db, 'T', 'Fit-out Co', { ...gmail, flags: { SEQUENCES_ENABLED: '1' } })
  assert.deepEqual([r.sent, sent.length], [0, 0])
  assert.deepEqual(db.prepare("SELECT status, stop_reason FROM sequences WHERE id = 's1'").get(), { status: 'stopped', stop_reason: LIKELY_NEEDS_CLICK })
})

test('once a page verifies the same address it stops being likely', () => {
  const { db, id } = setup([person, likely, { connector: 'discover', kind: 'email', value: 'dana.ruiz@northwind-dental.example', label: 'email verified on source page', source_url: team }])
  assert.equal(likelyRecipient(db, 'T', id, 'dana.ruiz@northwind-dental.example'), false)
  assert.equal(code(() => createDraft(db, 'T', id, 'Fit-out Co', { manual: true })), 'created', 'the ordinary Approve path')
})

test('the person\'s own approval of a likely draft is not refused for being likely', async () => {
  const { approve } = await import('../lib/outreach/service.ts')
  const { db, id } = setup([person, likely])
  const mid = createDraft(db, 'T', id, 'Fit-out Co', { manual: true, likely: true })
  const result = code(() => (approve as (...a: unknown[]) => unknown)(db, 'T', mid))
  assert.equal(result, 'sender_identity_missing', 'it reaches the ordinary account checks: no recipient refusal stands in the way')
})
