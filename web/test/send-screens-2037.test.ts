// #2037 (reopened Dec 23: "the send screens still contradict each other"). Seen on dazl.ai the same day in a workspace with
// Gmail connected send-only, sender details saved and autopilot not available (the beta): Settings said automatic follow-ups
// are not available and Outreach said nothing is sent automatically, while
//   - Follow-ups said "Turn on the follow-ups switch in Settings to start automatic follow-ups" (Settings shows no switch);
//   - Outreach opened with "only the later steps of a sequence you approved send without a click", described how a sequence
//     sends, read "Scheduler progress: replies read 701 h ago" and listed reply reading as an unmet sending prerequisite.
// Each page is rendered from what its own route reads for that workspace (followupOverview, schedulerReadiness), so a page
// that says something the account cannot do fails here.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import Database from 'better-sqlite3'
import { createElement, type ComponentType, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import * as authExplainer from '../lib/auth-google-explainer.ts'
import * as followupAskModule from '../lib/outreach/followup-ask.ts'
import * as followupWaitCopy from '../lib/outreach/followup-wait-copy.ts'
import { followupOverview } from '../lib/outreach/followups.ts'
import * as gmailNotice from '../lib/gmail/notice.ts'
import * as recipientCooldown from '../lib/outreach/recipient-cooldown.ts'
import { READ_CONSENT_VERSION } from '../lib/outreach/replies.ts'
import * as copyOutText from '../lib/outreach/copy-out-text.ts'
import * as draftFeedback from '../lib/outreach/draft-feedback.ts'
import * as reviewDraftsModule from '../lib/outreach/review-drafts.ts'
import { readBatchReviewState } from '../lib/outreach/review-drafts.ts'
import * as scanDrafts from '../lib/outreach/scan-drafts.ts'
import * as sendCapCopy from '../lib/outreach/send-cap-copy.ts'
import { schedulerReadiness } from '../lib/outreach/scheduler-readiness.ts'
import { approve, leadEvidenceState } from '../lib/outreach/service.ts'
import { approveSequence, createSequence, SequenceError, sequenceStepsView } from '../lib/outreach/sequences.ts'
import { createJob } from '../lib/scan/store.ts'
import { connect as connectMailbox } from './helpers/imap-mailbox.ts'
import * as schedulerCopy from '../lib/ops/scheduler-copy.ts'

const require = createRequire(import.meta.url)
const TENANT = 'send-only-tenant'
const NOW = Math.floor(Date.now() / 1000)

// The workspace as seen on dazl.ai: Gmail active without read permission, sender details saved, no autopilot row.
function sendOnlyWorkspace(reading = false) {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  db.prepare("INSERT INTO gmail_accounts (tenant_id, email, refresh_ct, status, read_granted) VALUES (?, 'owner@seller.example', 'ct', 'active', ?)").run(TENANT, reading ? 1 : 0)
  db.prepare("INSERT INTO outreach_settings (tenant_id, sender_name, postal_address) VALUES (?, 'Pat Seller', '1 King St W, Toronto ON M5H 1A1')").run(TENANT)
  if (reading) db.prepare('INSERT INTO mail_read_consent (tenant_id, version) VALUES (?, ?)').run(TENANT, READ_CONSENT_VERSION)
  return db
}

// Renders a client component's first paint with the given state, the way test/home-trial-count-1704.test.ts does: its
// useState calls take these values in order and its effects (the fetches) do not run.
function renderClient(file: string, states: unknown[], modules: Record<string, unknown>): string {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8')
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText
  const exports = {} as { default: ComponentType }
  const queue = [...states]
  vm.runInNewContext(compiled, {
    exports,
    process: { env: {} }, // NEXT_PUBLIC_DAZL_STAGING unset, as in a production build
    require(id: string) {
      if (id === 'react') return { useState: (initial: unknown) => [queue.length ? queue.shift() : initial, () => {}], useRef: (current: unknown) => ({ current }), useEffect: () => {}, useCallback: (fn: unknown) => fn }
      if (id in modules) return modules[id]
      return require(id)
    },
  })
  // the page's words: React's <!-- --> between adjacent text pieces joins them, a tag separates them
  return renderToStaticMarkup(createElement(exports.default)).replace(/<!-- -->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
}

const followupsPage = (data: unknown, error = '') => renderClient('../app/app/follow-ups/followups-client.tsx',
  [data == null ? null : { data, deadline: null }, false, error, [], [], ''], {
    'next/link': { default: ({ href, children }: { href: string; children: ReactNode }) => createElement('a', { href }, children) },
    '../gmail-gate': { default: () => createElement('p', null, 'Connect Gmail') },
    '@/lib/auth-google-explainer': authExplainer, '@/lib/focus-refresh': {},
    '@/lib/outreach/followup-ask': followupAskModule, '@/lib/outreach/recipient-cooldown': recipientCooldown,
  })

// The sequences route's own configuration facts, plus the scheduler progress dazl.ai showed for that workspace. dazl.ai runs with
// scheduled sending on; without SEQUENCES_ENABLED the operator has it off.
const SCHEDULER = { on: { SEQUENCES_ENABLED: '1' }, operatorOff: {} }
function sequencesData(db: Database.Database, env: Record<string, string> = SCHEDULER.on) {
  const { scheduler, gates } = schedulerReadiness(db, TENANT, env)
  return { scheduler, gates, sequences: [], test_addresses: [], status: {}, campaigns: [],
    freshness: { scheduler: 'fresh', state: 'healthy', reasons: [], holds: [], oldest_due: null,
      work: [{ kind: 'reply_sync', last_success_at: NOW - 701 * 3600, consecutive_failures: 0 }] } }
}
const sequencesSection = (data: unknown) => renderClient('../app/app/outreach/sequences-client.tsx',
  [data, false, null, '', '', false, null], {
    '@/app/app/caveat': { default: ({ summary, children }: { summary: ReactNode; children: ReactNode }) => createElement('div', null, summary, ' ', children) },
    '@/lib/ops/scheduler-copy': schedulerCopy, '@/lib/gmail/notice': gmailNotice, '@/lib/outreach/followup-wait-copy': followupWaitCopy,
  })

// Before availability is known, neither loading nor a failed overview may promise automatic sending.
for (const error of ['', 'Could not load follow-ups']) test(`#2037 Follow-ups makes no automation promise before an overview loads (${error || 'loading'})`, () => {
  const page = followupsPage(null, error)
  assert.doesNotMatch(page, /3 and 5 days after the last activity|A new reply from them stops the sequence|Automatic follow-ups only go/)
  assert.doesNotMatch(page, /They are off right now|Turn on the follow-ups switch/)
  if (error) assert.match(page, /Could not load follow-ups/)
})

// Settings (Replies) gives the beta sentence whether or not the account reads replies, so Follow-ups does too.
for (const reading of [false, true]) test(`#2037 Follow-ups says automatic follow-ups are not available during the beta, not to turn on a switch (reply reading ${reading ? 'on' : 'off'})`, async () => {
  const db = sendOnlyWorkspace(reading)
  const page = followupsPage(await followupOverview(sqliteDb(db), TENANT, { flags: {}, now: NOW }))
  assert.match(page, /Automatic follow-ups are not available during the beta: you write and send every reply yourself\./)
  assert.doesNotMatch(page, /Turn on the follow-ups switch/)
  assert.doesNotMatch(page, /They are off right now/)
  assert.doesNotMatch(page, /3 and 5 days after the last activity|A new reply from them stops the sequence/)
  assert.doesNotMatch(page, /A sequence starts when someone replies/)
})

test('#2037 where automatic follow-ups are available, Follow-ups still asks for the switch', async () => {
  const db = sendOnlyWorkspace(true)
  const page = followupsPage(await followupOverview(sqliteDb(db), TENANT, { flags: { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1' }, now: NOW }))
  assert.match(page, /Turn on the follow-ups switch in Settings to start automatic follow-ups\./)
  assert.match(page, /They are off right now\./)
  assert.match(page, /3 and 5 days after the last activity\. A new reply from them stops the sequence\./)
  assert.doesNotMatch(page, /not available during the beta/)
})

for (const [scheduler, env] of Object.entries(SCHEDULER)) {
  test(`#2037 with reply reading off, Cold sequences says only that sequences are not available (scheduler ${scheduler})`, () => {
    const page = sequencesSection(sequencesData(sendOnlyWorkspace(), env))
    assert.match(page, /Follow-up sequences are not available for your account: dazl connects to Gmail send-only and does not read replies/)
    assert.doesNotMatch(page, /For a sequence you create here/)
    assert.doesNotMatch(page, /One shared limit of 20 emails/)
    assert.doesNotMatch(page, /replies read/)
    assert.doesNotMatch(page, /Sending prerequisites|Reply reading is off/)
    assert.doesNotMatch(page, /Approved steps 2 and 3 will not send/)
  })

  test(`#2037 with reply reading on, Cold sequences keeps how a sequence sends and when replies were read (scheduler ${scheduler})`, () => {
    const page = sequencesSection(sequencesData(sendOnlyWorkspace(true), env))
    assert.match(page, /For a sequence you create here, you approve every word of all three steps before anything sends\./)
    assert.match(page, /One shared limit of 20 emails per account per day/)
    assert.match(page, /Scheduler progress: replies read 701 h ago\./)
    assert.doesNotMatch(page, /Follow-up sequences are not available/)
    if (scheduler === 'operatorOff') assert.match(page, /Scheduled sending is paused right now\. Approved steps 2 and 3 will not send until it resumes\./)
  })
}

// A draft sequence made through the create action while the workspace still read replies, listed the way the sequences route
// lists it (route.ts GET: its rows, evidence state and step view).
function withDraftSequence(db: Database.Database): string {
  const job = createJob(db, TENANT, { business_name: 'Seller Co', industry: 'web design', location: 'Toronto' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  db.prepare("INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence, human_confirmed_at, human_confirmed_from) VALUES ('lead-1', ?, 'Example Roofing', 'owner@roofing.example', 'Hiring roofers', 'https://roofing.example/jobs', 'Hiring roofers', 90, ?, 'test_review')").run(job, NOW)
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES ('msg-1', ?, 'lead-1', 'owner@roofing.example', 'A quick question', 'The first email, written for this roofer.')").run(TENANT)
  return createSequence(db, TENANT, 'msg-1')
}
function listedSequences(db: Database.Database) {
  const rows = db.prepare('SELECT id, message_id, lead_id, to_email, status, stop_reason FROM sequences WHERE tenant_id = ?').all(TENANT) as { id: string; message_id: string; lead_id: string; status: string }[]
  return rows.map(s => ({ ...s, evidence_state: leadEvidenceState(db, TENANT, s.lead_id), currentness_held: false, steps: sequenceStepsView(db, TENANT, s) }))
}

// With reply reading turned off after a sequence was drafted, its card showed steps 2 and 3 "3 days" and "7 days after step 1"
// and an "Approve exact words of all 3 steps" button, which the server always refuses (reading_not_enabled), right below
// "Follow-up sequences are not available for your account".
test('#2037 with reply reading off, a draft sequence offers no approval and no schedule, and keeps its words and Stop', () => {
  const db = sendOnlyWorkspace(true)
  const seq = withDraftSequence(db)
  db.prepare('UPDATE gmail_accounts SET read_granted = 0 WHERE tenant_id = ?').run(TENANT)
  db.prepare('DELETE FROM mail_read_consent WHERE tenant_id = ?').run(TENANT)
  assert.throws(() => approveSequence(db, TENANT, seq, () => {}, NOW), (e: Error) => (e as SequenceError).code === 'reading_not_enabled')
  const page = sequencesSection({ ...sequencesData(db), sequences: listedSequences(db) })
  assert.match(page, /Follow-up sequences are not available for your account/)
  assert.doesNotMatch(page, /Approve exact words of all 3 steps/)
  assert.doesNotMatch(page, /days after step 1/)
  assert.match(page, /This sequence cannot be approved while dazl does not read your replies\. Its words are kept\./)
  assert.match(page, /The first email, written for this roofer\./)
  assert.match(page, /Edit step 1 .*Edit step 2 .*Edit step 3 /)
  assert.match(page, /Stop sequence/)
})

test('#2037 with reply reading off, an approved sequence keeps its schedule and no "cannot be approved" line', () => {
  const db = sendOnlyWorkspace(true)
  const seq = withDraftSequence(db)
  approveSequence(db, TENANT, seq, id => approve(db, TENANT, id, true), NOW)
  db.prepare('UPDATE gmail_accounts SET read_granted = 0 WHERE tenant_id = ?').run(TENANT)
  db.prepare('DELETE FROM mail_read_consent WHERE tenant_id = ?').run(TENANT)
  const page = sequencesSection({ ...sequencesData(db), sequences: listedSequences(db) })
  assert.match(page, /Step 2 - 3 days after step 1 \(approved\)/)
  assert.match(page, /Step 3 - 7 days after step 1 \(approved\)/)
  assert.doesNotMatch(page, /cannot be approved while dazl does not read your replies/)
})

// A workspace that sends from its own app-password mailbox has a mailbox gate in place of the Gmail reading gate.
test('#2037 a workspace sending from its own mailbox still sees a draft sequence\'s schedule and approval button', async () => {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  db.prepare("INSERT INTO users (id, email, password_hash, salt) VALUES (?, 'pat@acme.example', 'h', 's')").run(TENANT)
  await connectMailbox(db, TENANT)
  db.prepare("INSERT INTO outreach_settings (tenant_id, sender_name, postal_address) VALUES (?, 'Pat Seller', '1 King St W, Toronto ON M5H 1A1')").run(TENANT)
  db.prepare('INSERT INTO mail_read_consent (tenant_id, version) VALUES (?, ?)').run(TENANT, READ_CONSENT_VERSION)
  withDraftSequence(db)
  const data = { ...sequencesData(db), sequences: listedSequences(db) }
  assert.deepEqual(data.gates.filter(g => g.id === 'mailbox' || g.id === 'read_consent').map(g => g.id), ['mailbox'])
  const page = sequencesSection(data)
  assert.match(page, /Step 2 - 3 days after step 1 \(draft\)/)
  assert.match(page, /Approve exact words of all 3 steps/)
  assert.doesNotMatch(page, /cannot be approved while dazl does not read your replies/)
})

test('#2037 with reply reading on, a draft sequence still shows its schedule and the approval button', () => {
  const db = sendOnlyWorkspace(true)
  withDraftSequence(db)
  const page = sequencesSection({ ...sequencesData(db), sequences: listedSequences(db) })
  assert.match(page, /Step 2 - 3 days after step 1 \(draft\)/)
  assert.match(page, /Step 3 - 7 days after step 1 \(draft\)/)
  assert.match(page, /Approve exact words of all 3 steps/)
  assert.doesNotMatch(page, /cannot be approved while dazl does not read your replies/)
})

// The Outreach page's first paint with the given sequences read (its sixth useState), or with the page's own first value before
// any read answered; autopilot not available as on dazl.ai.
const outreachPage = (sequencesOff?: boolean) => renderClient('../app/app/outreach/outreach-client.tsx',
  sequencesOff === undefined ? [{}, {}, [], {}, []] : [{}, {}, [], {}, [], sequencesOff], {
    '@/lib/outreach/review-drafts': reviewDraftsModule, '@/lib/outreach/draft-feedback': draftFeedback,
    '@/lib/outreach/followup-wait-copy': followupWaitCopy, '@/lib/gmail/notice': gmailNotice, '@/lib/outreach/scan-drafts': scanDrafts,
    '@/lib/outreach/send-cap-copy': sendCapCopy, '@/lib/outreach/recipient-cooldown': recipientCooldown, '@/lib/outreach/copy-out-text': copyOutText,
    '@/app/app/caveat': { default: ({ summary, children }: { summary: ReactNode; children: ReactNode }) => createElement('div', null, summary, ' ', children) },
    '../play-offer': { PlayOfferCard: () => null }, './provenance': { default: () => null }, './sequences-client': { default: () => null },
    './send-readiness': { default: () => null }, './copy-out': { default: () => null }, './whatsapp-out': { default: () => null },
  })
const answer = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch

test('#2037 Outreach opens with "nothing sends without your click" when no sequence can run', async () => {
  const gates = schedulerReadiness(sendOnlyWorkspace(), TENANT, SCHEDULER.on).gates
  const state = await readBatchReviewState(answer({ sequences: [], gates }))
  assert.equal(state?.sequencesOff, true)
  const page = outreachPage(state!.sequencesOff)
  assert.match(page, /Review and approve each email, then send it; nothing sends without your click\./)
  assert.doesNotMatch(page, /sequence/)
})

test('#2037 Outreach still names a sequence\'s later steps where sequences can run', async () => {
  const gates = schedulerReadiness(sendOnlyWorkspace(true), TENANT, SCHEDULER.on).gates
  const state = await readBatchReviewState(answer({ sequences: [], gates }))
  assert.equal(state?.sequencesOff, false)
  const page = outreachPage(state!.sequencesOff)
  assert.match(page, /Review and approve each email, then send it; only the later steps of a sequence you approved send without a click\./)
  assert.match(page, /A sequence sends its later steps only after you approve all three steps together\./)
})

test('#2037 before the sequences read answers, or when it fails, Outreach says nothing about sequences', async () => {
  // a failed read leaves the page's value as it was (outreach-client.tsx load), so on first load it stays the first value
  assert.equal(await readBatchReviewState(answer({ error: 'unavailable' }, 503)), null)
  const page = outreachPage()
  assert.match(page, /Review and approve each email, then send it\./)
  assert.doesNotMatch(page, /sequence|nothing sends without your click/)
})
