import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { addEnrichment, migrateConnectors } from '../lib/connectors/store.ts'
import { approve, copyOutBlockReason, createDraft, editDraft, markSentManually, manualDraftBlockReason, OutreachError, saveSettings, sendMessage } from '../lib/outreach/service.ts'
import { ATTESTATIONS, CONSENT_VERSION, drainFirstTouch, enable, migrateAutopilot, offerHashFor } from '../lib/outreach/autopilot.ts'
import { completeOAuth, GMAIL_READ_SCOPE, startOAuth } from '../lib/gmail/oauth.ts'
import { acceptReadConsent, migrateReplies } from '../lib/outreach/replies.ts'
import { approveSequence, createSequence, migrateSequences, runSequences } from '../lib/outreach/sequences.ts'
import { grantConsent, migrateLedger } from '../lib/outreach/ledger.ts'
import { runFollowups, setFollowups } from '../lib/outreach/followups.ts'
import { createReopenDraft, migrateReopen, sendReopen } from '../lib/outreach/reopen.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { createJob, migrateScan } from '../lib/scan/store.ts'
import { migrateMemory, saveMemory } from '../lib/memory.ts'

const DAY = 86400
const tenant = 'scheduling-workspace'
const site = 'account-1.example'
const senderDomain = 'sender.example'
const now = Math.floor(Date.now() / 1000)

function workspace(db: Database.Database, id = tenant) {
  db.prepare('INSERT INTO users (id) VALUES (?)').run(id)
  saveMemory(db, id, { positioning: 'We sell work scheduling software to companies staffing new locations.' })
  saveSettings(db, id, { sender_name: 'Sender A', postal_address: '123 Example Street, Example City' })
}

function setup() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateMemory(db)
  db.exec('CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY)')
  workspace(db)
  return db
}

function play(db: Database.Database, id = tenant) {
  const job = createJob(db, id, { business_name: 'Sender Workspace', industry: 'Construction', location: 'Toronto' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  return job
}

function lead(db: Database.Database, local: string, opts: { tenant?: string; job?: string; site?: string; confirmed?: boolean } = {}) {
  const id = opts.tenant ?? tenant
  const job = opts.job ?? play(db, id)
  const domain = opts.site ?? site
  const leadId = `${job}-${local}`
  const source = `https://${domain}/news/regional-office`
  db.prepare(`INSERT INTO leads (id, scan_job_id, company, company_domain, contact, signal, source_url, evidence_excerpt, confidence, human_confirmed_at, human_confirmed_from)
    VALUES (?, ?, 'Company A', ?, ?, 'Opened a regional office', ?, 'Company A opened a regional office.', 85, ?, 'review')`)
    .run(leadId, job, domain, `${local}@${domain}`, source, now)
  if (opts.confirmed !== false) addEnrichment(db, id, leadId, { connector: 'sitecrawl', kind: 'domain', value: `${domain}|evidence_own_domain`, label: 'domain-basis-v1:evidence_own_domain', confidence: null, source_url: source, source_date: new Date(now * 1000).toISOString().slice(0, 10), retrieved_at: now })
  return leadId
}

function draft(db: Database.Database, leadId: string) {
  return createDraft(db, tenant, leadId, 'Sender Workspace', { manual: true })
}

async function record(db: Database.Database, message: string, at: number) {
  const wordsRev = db.prepare('SELECT words_rev FROM outreach_messages WHERE id = ?').pluck().get(message) as number
  return markSentManually(db, tenant, message, { wordsRev, now: at })
}

test('#855: a recorded send holds a different address at the confirmed company, not another company, run-mate or workspace', async t => {
  const db = setup()
  t.after(() => db.close())
  const job = play(db)
  const prior = draft(db, lead(db, 'contact-1', { job }))
  approve(db, tenant, prior, false, { copyOut: true })
  await record(db, prior, now - DAY)

  const otherPlay = lead(db, 'contact-2', { site: 'people.account-1.example' })
  assert.equal(manualDraftBlockReason(db, tenant, otherPlay), 'account_cooldown')
  assert.throws(() => draft(db, otherPlay), { code: 'account_cooldown' })
  assert.equal(db.prepare('SELECT COUNT(*) FROM outreach_messages WHERE lead_id = ?').pluck().get(otherPlay), 0)
  assert.equal(manualDraftBlockReason(db, tenant, lead(db, 'contact-3', { job })), null)
  assert.equal(manualDraftBlockReason(db, tenant, lead(db, 'contact-4', { site: 'account-2.example' })), null)
  assert.equal(manualDraftBlockReason(db, tenant, lead(db, 'contact-5', { confirmed: false })), null)
  workspace(db, 'other-workspace')
  assert.equal(manualDraftBlockReason(db, 'other-workspace', lead(db, 'contact-2', { tenant: 'other-workspace' })), null)
})

test('#855: one play’s contact holds existing drafts and copy-out but does not prevent truthful recording', async t => {
  const db = setup()
  t.after(() => db.close())
  const first = draft(db, lead(db, 'contact-1'))
  const approved = draft(db, lead(db, 'contact-2'))
  const pending = draft(db, lead(db, 'contact-3'))
  approve(db, tenant, first, false, { copyOut: true })
  approve(db, tenant, approved, false, { copyOut: true })
  await record(db, first, now)

  assert.throws(() => approve(db, tenant, pending, false, { copyOut: true }), { code: 'account_cooldown' })
  assert.equal(copyOutBlockReason(db, tenant, approved, { now }), 'account_cooldown')
  assert.equal(await record(db, approved, now), 'recorded')
})

test('#855: after 30 days a prior approval still needs review, but a new approval can release the email', async t => {
  const db = setup()
  t.after(() => db.close())
  const first = draft(db, lead(db, 'contact-1'))
  const approved = draft(db, lead(db, 'contact-2'))
  approve(db, tenant, first, false, { copyOut: true })
  approve(db, tenant, approved, false, { copyOut: true })
  db.prepare('UPDATE outreach_signal_context SET captured_at = ? WHERE message_id = ?').run(now - 40 * DAY, approved)
  const priorContact = now - 35 * DAY
  await record(db, first, priorContact)

  assert.equal(copyOutBlockReason(db, tenant, approved, { now: priorContact + 30 * DAY }), 'account_cooldown')
  assert.equal(copyOutBlockReason(db, tenant, approved, { now: priorContact + 30 * DAY + 1 }), 'account_contacted_since_approval')
  editDraft(db, tenant, approved, { subject: 'Scheduling at your new office', body: 'I read about your new office. Would you like to discuss how your team schedules work?' })
  approve(db, tenant, approved, false, { copyOut: true })
  assert.equal(copyOutBlockReason(db, tenant, approved, { now }), null)
})

async function connectMailbox(db: Database.Database, read = false) {
  const env = { GOOGLE_CLIENT_ID: 'disposable-oauth-client', GOOGLE_CLIENT_SECRET: 'disposable', PUBLIC_BASE_URL: 'https://app.example' }
  const master = randomBytes(32)
  const identity = Buffer.from(JSON.stringify({ email: `sender@${senderDomain}`, email_verified: true })).toString('base64url')
  const state = new URL(startOAuth(db, tenant, { env, now })).searchParams.get('state')!
  const fetchImpl: typeof fetch = async (input, init) => {
    assert.equal(String(input), 'https://oauth2.googleapis.com/token')
    const grant = new URLSearchParams(String(init?.body)).get('grant_type')
    if (grant === 'authorization_code') return Response.json({ refresh_token: 'oauth-refresh', scope: `openid email https://www.googleapis.com/auth/gmail.send${read ? ` ${GMAIL_READ_SCOPE}` : ''}`, id_token: `header.${identity}.signature` })
    assert.equal(grant, 'refresh_token')
    return Response.json({ access_token: 'oauth-access', expires_in: 3600, token_type: 'Bearer' })
  }
  await completeOAuth(db, tenant, 'authorization-code', state, { env, master, now, fetchImpl })
  return { env, master, now, fetchImpl }
}

test('#855: while one play waits on transport, a second play cannot dispatch to the same company', async t => {
  const db = setup()
  t.after(() => db.close())
  const mailbox = await connectMailbox(db)
  const first = draft(db, lead(db, 'contact-1'))
  const second = draft(db, lead(db, 'contact-2'))
  approve(db, tenant, first); approve(db, tenant, second)
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const delivered: string[] = []
  const sendFn = async (_token: string, raw: string) => {
    const message = Buffer.from(raw, 'base64url').toString('utf8')
    delivered.push(message.match(/^To: (.+)$/m)?.[1]?.trim() ?? '')
    entered.resolve()
    if (delivered.length === 1) await finish.promise
    return { id: 'gmail-sent-message', threadId: 'gmail-thread' }
  }
  const deps = { ...mailbox, sendFn }
  const dispatch = sendMessage(db, tenant, first, deps)
  try {
    await Promise.race([entered.promise, dispatch])
    assert.deepEqual(delivered, [`contact-1@${site}`])
    await assert.rejects(sendMessage(db, tenant, second, deps), { code: 'account_cooldown' })
    assert.equal(db.prepare('SELECT status FROM outreach_messages WHERE id = ?').pluck().get(second), 'approved')
  } finally {
    finish.resolve()
    await dispatch
  }
  assert.equal(await dispatch, 'sent')
})

async function warmThread(db: Database.Database, threadAge = 5 * DAY, savedThreadId = true) {
  const thread = '191629fb8db3df10'
  const email = `contact-1@${site}`
  const leadId = lead(db, 'contact-1')
  const message = draft(db, leadId)
  approve(db, tenant, message, false, { copyOut: true })
  await record(db, message, now - 55 * DAY)
  db.prepare('UPDATE outreach_messages SET gmail_id = ?, thread_id = ?, sent_manually_at = NULL WHERE id = ?')
    .run(thread, savedThreadId ? thread : null, message)
  db.prepare('INSERT INTO followup_threads (tenant_id, thread_id, lead_id, to_email, root_message_id, last_activity_at, last_lead_reply_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(tenant, thread, leadId, email, `dazl.${message}@${senderDomain}`, now - threadAge, now - threadAge)
  return { thread, leadId, email }
}

test('#855: a thread follow-up claim counts even if the original send has no saved Gmail thread ID', async t => {
  const db = setup()
  t.after(() => db.close())
  migrateReplies(db)
  const { thread } = await warmThread(db, 5 * DAY, false)
  const next = lead(db, 'contact-2')
  assert.equal(manualDraftBlockReason(db, tenant, next), null)
  db.prepare("INSERT INTO followup_messages (tenant_id, thread_id, step, status, created_at) VALUES (?, ?, 0, 'sending', ?)").run(tenant, thread, now)
  assert.equal(manualDraftBlockReason(db, tenant, next), 'account_cooldown')
})

test('#855: the warm follow-up runner waits instead of claiming a thread at a recently contacted company', async t => {
  const db = setup()
  t.after(() => db.close())
  migrateReplies(db); migrateAutopilot(db); migrateLedger(db)
  const mailbox = await connectMailbox(db)
  const { email, thread } = await warmThread(db)
  const recent = draft(db, lead(db, 'contact-2'))
  approve(db, tenant, recent, false, { copyOut: true })
  await record(db, recent, now - DAY)
  enable(db, tenant, { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 3 })
  setFollowups(db, tenant, true)
  grantConsent(db, tenant, email, { channel: 'email', scope: 'followup', basis: 'inbound_reply', evidenceRef: `thread:${thread}`, now: now - 5 * DAY })
  const flags = { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1' }
  let handoffs = 0
  const result = await runFollowups(db, tenant, 'Sender Workspace', { ...mailbox, flags, sendFn: async () => { handoffs++; return { id: 'gmail-sent-message' } } })
  assert.deepEqual(result, { sent: 0, skipped: 1 })
  assert.equal(handoffs, 0)
  assert.equal(db.prepare("SELECT detail FROM autopilot_audit WHERE action = 'followup_skipped' AND tenant_id = ? ORDER BY created_at DESC LIMIT 1").pluck().get(tenant), 'account_cooldown')
  assert.equal(db.prepare('SELECT count(*) FROM followup_messages WHERE tenant_id = ? AND thread_id = ?').pluck().get(tenant, thread), 0)
})

for (const path of ['first touch', 'warm follow-up', 'sequence'] as const) {
  for (const [contact, hold] of [['company', 'account_cooldown'], ['recipient', 'recipient_cooldown'], ['unrelated', null]] as const) {
    test(`#855: ${path} ${hold ? `holds for the same ${contact}` : 'still sends for an unrelated contact'} recorded during provider preparation`, async t => {
      const db = setup()
      t.after(() => db.close())
      migrateReplies(db); migrateAutopilot(db); migrateLedger(db); migrateSequences(db)
      const mailbox = await connectMailbox(db, path === 'sequence')
      const recent = draft(db, lead(db, contact === 'recipient' ? 'contact-1' : 'contact-2',
        { site: contact === 'unrelated' ? 'account-2.example' : site, confirmed: contact !== 'recipient' }))
      approve(db, tenant, recent, false, { copyOut: true })
      let message = '', thread = '', sequence = ''
      if (path === 'warm follow-up') {
        const warm = await warmThread(db)
        thread = warm.thread
        enable(db, tenant, { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 3 })
        setFollowups(db, tenant, true)
        grantConsent(db, tenant, warm.email, { channel: 'email', scope: 'followup', basis: 'inbound_reply', evidenceRef: `thread:${thread}`, now: now - 5 * DAY })
      } else {
        message = draft(db, lead(db, 'contact-1'))
        if (path === 'sequence') {
          acceptReadConsent(db, tenant)
          sequence = createSequence(db, tenant, message)
          approveSequence(db, tenant, sequence, id => approve(db, tenant, id, true), now - 5 * DAY)
          thread = '191629fb8db3df10'
          assert.equal(await sendMessage(db, tenant, message, { ...mailbox, now: now - 5 * DAY,
            sendFn: async () => ({ id: '191629fb8db3df10', threadId: thread }) }), 'sent')
        } else {
          approve(db, tenant, message)
        }
      }
      const state = path === 'sequence'
        ? () => db.prepare('SELECT status, claimed_at FROM sequence_steps WHERE sequence_id = ? AND step = 2').get(sequence)
        : path === 'warm follow-up'
          ? () => db.prepare('SELECT status FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND step = 0').get(tenant, thread)
          : () => db.prepare('SELECT status, claimed_at FROM outreach_messages WHERE id = ?').get(message)
      let recorded: Awaited<ReturnType<typeof record>> | undefined
      const handoffs: string[] = []
      const deps = {
        ...mailbox,
        flags: { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1', SEQUENCES_ENABLED: '1' },
        fetchImpl: (async (input, init) => {
          if (String(input) === 'https://gmail.googleapis.com/gmail/v1/users/me/threads/' + thread + '?format=full') return Response.json({ messages: [] })
          if (String(input).startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages?q=')) return Response.json({ messages: [] })
          const response = await mailbox.fetchImpl(input, init)
          // Sequence reply sync also refreshes a token, before any step has been claimed.
          if ((state() as { status: string } | undefined)?.status === 'sending') recorded = await record(db, recent, now)
          return response
        }) satisfies typeof fetch,
        sendFn: async (_token: string, raw: string) => {
          handoffs.push(Buffer.from(raw, 'base64url').toString('utf8').match(/^To: (.+)$/m)?.[1]?.trim() ?? '')
          return { id: '191629fb8db3df11', threadId: thread }
        },
      }
      const proveHandoff = () => {
        assert.equal(recorded, 'recorded', 'the other play recorded contact while the dispatch claim was held')
        assert.deepEqual(handoffs, hold ? [] : [`contact-1@${site}`], 'only eligible mail reaches transport')
      }
      if (path === 'first touch') {
        const result = await sendMessage(db, tenant, message, deps).then(status => ({ status }), (error: unknown) => ({ error }))
        proveHandoff()
        if (hold) {
          assert.ok('error' in result && result.error instanceof OutreachError)
          assert.equal(result.error.code, hold)
        } else {
          assert.deepEqual(result, { status: 'sent' })
        }
      } else {
        const result = await (path === 'warm follow-up' ? runFollowups : runSequences)(db, tenant, 'Sender Workspace', deps)
        proveHandoff()
        assert.equal(result.stopped, undefined)
        assert.equal(result.sent, hold ? 0 : 1)
        if (hold) {
          assert.equal(result.skipped, 1)
          const action = path === 'warm follow-up' ? 'followup_skipped' : 'sequence_skipped'
          assert.equal(db.prepare('SELECT detail FROM autopilot_audit WHERE tenant_id = ? AND action = ?').pluck().get(tenant, action), hold)
        }
      }
      if (hold) assert.deepEqual(state(), path === 'warm follow-up' ? undefined : { status: 'approved', claimed_at: null })
    })
  }
}

test('#855: a saved warm re-open stops before sending if another play contacted the company', async t => {
  const db = setup()
  t.after(() => db.close())
  migrateReplies(db); migrateReopen(db)
  const mailbox = await connectMailbox(db)
  const { thread } = await warmThread(db, 41 * DAY)
  createReopenDraft(db, tenant, thread, 'Sender Workspace')
  const recent = draft(db, lead(db, 'contact-2'))
  approve(db, tenant, recent, false, { copyOut: true })
  await record(db, recent, now - DAY)
  let handoffs = 0
  await assert.rejects(sendReopen(db, tenant, thread, { ...mailbox, sendFn: async () => { handoffs++; return { id: 'gmail-sent-message' } } }), { code: 'account_cooldown' })
  assert.equal(handoffs, 0)
  assert.equal(db.prepare('SELECT status FROM reopen_messages WHERE tenant_id = ? AND thread_id = ?').pluck().get(tenant, thread), 'draft')
})

test('#855: the old first-touch drain returns a cooled-down draft for review without sending or discarding it', async t => {
  const db = setup()
  t.after(() => db.close())
  migrateAutopilot(db)
  const mailbox = await connectMailbox(db)
  const first = draft(db, lead(db, 'contact-1'))
  const waitingLead = lead(db, 'contact-2')
  const waiting = draft(db, waitingLead)
  approve(db, tenant, first, false, { copyOut: true })
  await record(db, first, now - 8 * DAY)
  enable(db, tenant, { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 3 })
  db.prepare("UPDATE outreach_messages SET hold_reason = 'daily_cap', hold_until = ?, hold_policy = ?, offer_hash = ? WHERE id = ?")
    .run(now - 60, CONSENT_VERSION, offerHashFor(db, tenant, waitingLead), waiting)
  const flags = { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1', AUTOPILOT_WARMUP: '1' }
  let handoffs = 0
  const result = await drainFirstTouch(db, tenant, { ...mailbox, flags, sendFn: async () => { handoffs++; return { id: 'gmail-sent-message' } } })
  assert.equal(handoffs, 0)
  assert.deepEqual(result, { sent: 0, held: 1, skipped: 0 })
  assert.deepEqual(db.prepare('SELECT status, hold_reason, hold_until FROM outreach_messages WHERE id = ?').get(waiting), {
    status: 'draft', hold_reason: null, hold_until: null,
  })
})
