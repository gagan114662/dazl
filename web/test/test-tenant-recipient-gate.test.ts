// The env-designated test tenant (OUTREACH_TEST_TENANT_ID) may address only the approved test
// inbox. Every send path (draft, manual send, autopilot, follow-up, sequence step, re-open) runs
// the shared recipientAllowed gate synchronously before a send, so narrowing it here narrows
// every path at once - this is a fail-closed recipient restriction at the authoritative send
// boundary, not a UI rule. The testing grant is "no sends except the approved self-inbox"; a
// missing or malformed allowlist fails closed. Code gate only, not evidence of user permission.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { seedOffers } from './helpers/seed-offer.ts'
import { migrateScan, createJob } from '../lib/scan/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { migrateSequences, setTestAddresses, testAddresses } from '../lib/outreach/sequences.ts'
import { configuredTestInbox } from '../lib/outreach/test-inbox.ts'
import { migrateConnectors } from '../lib/connectors/store.ts'
import { approve, copyOutBlockReason, createDraft, recipientAllowed, saveSettings, sendBlockReason, sendMessage, type Deps } from '../lib/outreach/service.ts'
import { TEST_INBOX } from './helpers/test-inbox.ts'
import { completeOAuth, startOAuth, GMAIL_READ_SCOPE } from '../lib/gmail/oauth.ts'
import { ATTESTATIONS, CONSENT_VERSION, enable, migrateAutopilot } from '../lib/outreach/autopilot.ts'
import { migrateLedger } from '../lib/outreach/ledger.ts'
import { acceptReadConsent, migrateReplies } from '../lib/outreach/replies.ts'
import { runFollowups } from '../lib/outreach/followups.ts'
import { approveSequence, createSequence, runSequences } from '../lib/outreach/sequences.ts'
import { runCalibration } from '../lib/outreach/calibration.ts'
import { acceptLaunchPolicy, LAUNCH_POLICY_VERSION } from '../lib/outreach/launch-policy.ts'

const master = randomBytes(32)
// These values exist only in this process. The OAuth HTTP exchange is stubbed.
const fixtureRefreshToken = randomBytes(16).toString('hex')
const fixtureAccessToken = randomBytes(16).toString('hex')
const oauthEnv = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: randomBytes(16).toString('hex'), PUBLIC_BASE_URL: 'https://app.test' }
const NOW = 1_800_000_000
const T = 'tenant-designated-test'
const OTHER = 'tenant-other'
const BUSINESS = 'ceo@acme.example'
const CONSUMER = 'someone@yahoo.com'

function setup() {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); seedOffers(db, [T, OTHER]); migrateSequences(db); migrateConnectors(db)
  return db
}
const designated = <R>(fn: () => R): R => {
  const prior = process.env.OUTREACH_TEST_TENANT_ID
  process.env.OUTREACH_TEST_TENANT_ID = T
  try { return fn() } finally { if (prior === undefined) delete process.env.OUTREACH_TEST_TENANT_ID; else process.env.OUTREACH_TEST_TENANT_ID = prior }
}
const designatedAsync = async (fn: () => Promise<void>): Promise<void> => {
  const prior = process.env.OUTREACH_TEST_TENANT_ID
  process.env.OUTREACH_TEST_TENANT_ID = T
  try { await fn() } finally { if (prior === undefined) delete process.env.OUTREACH_TEST_TENANT_ID; else process.env.OUTREACH_TEST_TENANT_ID = prior }
}
async function connect(db: Database.Database, tenant: string) {
  const state = new URL(startOAuth(db, tenant, { env: oauthEnv, now: NOW })).searchParams.get('state')!
  const token = 'x.' + Buffer.from(JSON.stringify({ email: 'me@acme.example', email_verified: true })).toString('base64url') + '.y'
  await completeOAuth(db, tenant, 'code', state, { env: oauthEnv, master, now: NOW, fetchImpl: (async () => new Response(JSON.stringify({ refresh_token: fixtureRefreshToken, scope: 'openid email https://www.googleapis.com/auth/gmail.send', id_token: token }))) as unknown as typeof fetch })
}
function addLead(db: Database.Database, tenant: string, contact: string) {
  const job = createJob(db, tenant, { business_name: 'Acme', industry: 'roofing', location: 'Toronto' })
  const id = randomBytes(12).toString('hex')
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  db.prepare('INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, evidence_excerpt, confidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    id, job, 'Acme Corp', contact, 'Hiring five roofers', 'https://news.example/a', 'Acme Corp is hiring five roofers', 85)
  db.prepare("UPDATE leads SET human_confirmed_at = 1800000000, human_confirmed_from = 'test_review' WHERE id = ?").run(id)
  return id
}

test('designated test tenant: only the exact approved, allowlisted test inbox is addressable', () => {
  const db = setup()
  designated(() => {
    // a business recipient is refused for the designated tenant (the pre-fix gap)
    assert.equal(recipientAllowed(db, T, BUSINESS), false)
    // any other consumer address stays refused
    assert.equal(recipientAllowed(db, T, CONSUMER), false)
    // the approved inbox is refused while the allowlist row is missing: fail closed
    assert.equal(recipientAllowed(db, T, TEST_INBOX), false)
    // ...and while the allowlist is malformed: fail closed
    db.prepare("INSERT INTO sequence_settings (tenant_id, test_addresses) VALUES (?, ?)").run(T, 'not json{')
    assert.equal(recipientAllowed(db, T, TEST_INBOX), false)
    // only the exact allowlisted inbox passes
    setTestAddresses(db, T, [TEST_INBOX])
    assert.equal(recipientAllowed(db, T, TEST_INBOX), true)
    // an address merely sharing the inbox local part or a lookalike domain does not
    assert.equal(recipientAllowed(db, T, 'dazl-test-fixture@gmail.com.evil.example'), false)
    assert.equal(recipientAllowed(db, T, 'other@gmail.com'), false)
  })
})

test('#2729 the test workspace requires one configured, allowlisted recipient', () => {
  const db = setup()
  const configured = 'dazl-qa-recipient@example.test'
  setTestAddresses(db, T, [TEST_INBOX, configured, BUSINESS])
  const prior = process.env.OUTREACH_TEST_INBOX
  try {
    designated(() => {
      delete process.env.OUTREACH_TEST_INBOX
      assert.equal(recipientAllowed(db, T, TEST_INBOX), false)
      process.env.OUTREACH_TEST_INBOX = `${configured}, ${BUSINESS}`
      assert.equal(recipientAllowed(db, T, configured), false)
      process.env.OUTREACH_TEST_INBOX = configured.toUpperCase()
      assert.equal(recipientAllowed(db, T, TEST_INBOX), false)
      assert.equal(recipientAllowed(db, T, BUSINESS), false)
      assert.equal(recipientAllowed(db, T, configured), true)
      assert.equal(recipientAllowed(db, OTHER, BUSINESS), true)
    })
  } finally {
    if (prior === undefined) delete process.env.OUTREACH_TEST_INBOX
    else process.env.OUTREACH_TEST_INBOX = prior
    db.close()
  }
})

const MALFORMED_INBOXES = [
  'qa..owner@example.test', '.qa@example.test', 'qa.@example.test',
  'qa@-mail.example.test', 'qa@mail-.example.test', 'qa@example.-test',
]
const VALID_INBOX = 'qa.owner@mail-team.example.test'

test('#2729 review: configuration rejects malformed inboxes', () => {
  assert.equal(configuredTestInbox(` ${VALID_INBOX.toUpperCase()} `), VALID_INBOX)
  for (const email of MALFORMED_INBOXES) assert.equal(configuredTestInbox(email), null, email)
})

test('#2729 review: saving the test allowlist drops malformed inboxes', () => {
  const db = setup()
  try {
    setTestAddresses(db, T, [...MALFORMED_INBOXES, ` ${VALID_INBOX.toUpperCase()} `])
    assert.deepEqual(testAddresses(db, T), [VALID_INBOX])
  } finally { db.close() }
})

test('#2729 review: a malformed inbox is refused even if already in the stored allowlist', () => {
  const db = setup()
  const prior = process.env.OUTREACH_TEST_INBOX
  try {
    db.prepare('INSERT INTO sequence_settings (tenant_id, test_addresses) VALUES (?, ?)').run(T, JSON.stringify([...MALFORMED_INBOXES, VALID_INBOX]))
    designated(() => {
      process.env.OUTREACH_TEST_INBOX = VALID_INBOX
      assert.equal(recipientAllowed(db, T, VALID_INBOX), true)
      for (const email of MALFORMED_INBOXES) {
        process.env.OUTREACH_TEST_INBOX = email
        assert.equal(recipientAllowed(db, T, email), false, email)
      }
    })
  } finally {
    if (prior === undefined) delete process.env.OUTREACH_TEST_INBOX
    else process.env.OUTREACH_TEST_INBOX = prior
    db.close()
  }
})

test('#1364 a real company address names the test workspace restriction, personal providers keep their own reason', () => {
  const db = setup()
  designated(() => {
    setTestAddresses(db, T, [TEST_INBOX])
    const company = addLead(db, T, BUSINESS)
    const personal = addLead(db, T, CONSUMER)
    assert.throws(() => createDraft(db, T, company, 'Acme'), /test_tenant_recipient/)
    assert.throws(() => createDraft(db, T, personal, 'Acme'), /personal_email/)
    assert.equal(db.prepare('SELECT COUNT(*) FROM outreach_messages').pluck().get(), 0)
  })
})

test('other tenants are unaffected by the designation', () => {
  const db = setup()
  designated(() => {
    assert.equal(recipientAllowed(db, OTHER, BUSINESS), true)
    assert.equal(recipientAllowed(db, OTHER, CONSUMER), false)
    setTestAddresses(db, OTHER, [TEST_INBOX])
    assert.equal(recipientAllowed(db, OTHER, TEST_INBOX), false)
  })
})

test('with no tenant designated, the test inbox is never addressable', () => {
  const db = setup()
  setTestAddresses(db, T, [TEST_INBOX])
  assert.equal(recipientAllowed(db, T, TEST_INBOX), false)
  assert.equal(recipientAllowed(db, T, BUSINESS), true)
})

test('send boundary: an approved draft to a business address is refused for the designated tenant', async () => {
  const db = setup()
  await connect(db, T)
  saveSettings(db, T, { sender_name: 'Pat Smith', postal_address: '1 King St W, Toronto ON M5H 1A1, Canada' })
  const id = createDraft(db, T, addLead(db, T, BUSINESS), 'Acme')
  approve(db, T, id)
  designated(() => {
    setTestAddresses(db, T, [TEST_INBOX])
    // the shared pre-claim checks sendMessage runs refuse it as an address this tenant may not use
    assert.equal(sendBlockReason(db, T, id, { skipAccount: true }), 'test_tenant_recipient')
  })
})

test('send boundary: the approved test inbox stays sendable within the other existing gates', async () => {
  const db = setup()
  await connect(db, T)
  saveSettings(db, T, { sender_name: 'Pat Smith', postal_address: '1 King St W, Toronto ON M5H 1A1, Canada' })
  designated(() => {
    setTestAddresses(db, T, [TEST_INBOX])
    const id = createDraft(db, T, addLead(db, T, TEST_INBOX), 'Acme')
    approve(db, T, id)
    // the recipient gate passes; nothing else in the read-only pre-send chain refuses it
    assert.equal(sendBlockReason(db, T, id, { skipAccount: true }), null)
  })
})

test('#2729 review: designation revocation holds stored work-domain test mail, not ordinary mail', async t => {
  const db = setup()
  t.after(() => db.close())
  await connect(db, T)
  saveSettings(db, T, { sender_name: 'Test Operator', postal_address: '100 Example Road, Exampletown EX 00000' })
  const priorInbox = process.env.OUTREACH_TEST_INBOX
  const priorTenant = process.env.OUTREACH_TEST_TENANT_ID
  try {
    delete process.env.OUTREACH_TEST_TENANT_ID
    const ordinary = createDraft(db, T, addLead(db, T, BUSINESS), 'Acme')
    approve(db, T, ordinary)
    process.env.OUTREACH_TEST_TENANT_ID = T
    process.env.OUTREACH_TEST_INBOX = VALID_INBOX
    setTestAddresses(db, T, [VALID_INBOX])
    const stored = createDraft(db, T, addLead(db, T, VALID_INBOX), 'Acme')
    approve(db, T, stored)
    assert.equal(sendBlockReason(db, T, stored, { skipAccount: true, now: NOW }), null)
    delete process.env.OUTREACH_TEST_TENANT_ID
    assert.equal(sendBlockReason(db, T, ordinary, { skipAccount: true, now: NOW }), null)
    assert.equal(sendBlockReason(db, T, stored, { skipAccount: true, now: NOW }), 'test_tenant_recipient')
    process.env.OUTREACH_TEST_TENANT_ID = OTHER
    assert.equal(copyOutBlockReason(db, T, stored, { now: NOW }), 'test_tenant_recipient')
    assert.equal(sendBlockReason(db, T, ordinary, { skipAccount: true, now: NOW }), null)
  } finally {
    if (priorInbox === undefined) delete process.env.OUTREACH_TEST_INBOX
    else process.env.OUTREACH_TEST_INBOX = priorInbox
    if (priorTenant === undefined) delete process.env.OUTREACH_TEST_TENANT_ID
    else process.env.OUTREACH_TEST_TENANT_ID = priorTenant
  }
})

test('#2729 review: removing the designation during token refresh blocks a stored test message at handoff', async t => {
  const db = setup()
  t.after(() => db.close())
  await connect(db, T)
  saveSettings(db, T, { sender_name: 'Test Operator', postal_address: '100 Example Road, Exampletown EX 00000' })
  const priorInbox = process.env.OUTREACH_TEST_INBOX
  try {
    process.env.OUTREACH_TEST_INBOX = VALID_INBOX
    await designatedAsync(async () => {
      setTestAddresses(db, T, [VALID_INBOX])
      const id = createDraft(db, T, addLead(db, T, VALID_INBOX), 'Acme')
      approve(db, T, id)
      let transportCalls = 0
      const fetchImpl: typeof fetch = async () => {
        delete process.env.OUTREACH_TEST_TENANT_ID
        return json({ access_token: fixtureAccessToken })
      }
      const sendFn: NonNullable<Deps['sendFn']> = async () => {
        transportCalls++
        throw new Error('no transport in this test')
      }
      await assert.rejects(sendMessage(db, T, id, { env: oauthEnv, master, now: NOW, baseUrl: 'https://app.test', fetchImpl, sendFn }), { code: 'test_tenant_recipient' })
      assert.equal(transportCalls, 0)
      assert.deepEqual(db.prepare('SELECT status, claimed_at FROM outreach_messages WHERE id = ?').get(id), { status: 'approved', claimed_at: null })
    })
  } finally {
    if (priorInbox === undefined) delete process.env.OUTREACH_TEST_INBOX
    else process.env.OUTREACH_TEST_INBOX = priorInbox
  }
})

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status })

// An approved draft to the approved inbox whose allowlist row is revoked DURING the token
// await must not send: the recipient gate is re-proved after the last await, fail closed.
test('send boundary: allowlist revocation during the token await stops the send (TOCTOU)', async () => {
  const db = setup()
  await connect(db, T)
  saveSettings(db, T, { sender_name: 'Pat Smith', postal_address: '1 King St W, Toronto ON M5H 1A1, Canada' })
  await designatedAsync(async () => {
    setTestAddresses(db, T, [TEST_INBOX])
    const id = createDraft(db, T, addLead(db, T, TEST_INBOX), 'Acme')
    approve(db, T, id)
    const sent: string[] = []
    const fetchImpl = (async (u: unknown) => {
      if (String(u).includes('oauth2') || String(u).includes('token')) {
        // the operator narrows the allowlist while the send path waits on the token
        db.prepare('DELETE FROM sequence_settings WHERE tenant_id = ?').run(T)
        return json({ access_token: fixtureAccessToken })
      }
      return json({}, 404)
    }) as unknown as typeof fetch
    await assert.rejects(
      sendMessage(db, T, id, { env: oauthEnv, master, now: NOW, baseUrl: 'https://app.test', fetchImpl, sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'gm1' } }) as never }),
      /personal_email/,
    )
    assert.equal(sent.length, 0)
  })
})

// The same revocation during a sequence step's token await: the step is unclaimed and the
// sequence stops with the recipient reason; Gmail is never called for it.
test('sequence step: allowlist revocation during the token await stops the step and the sequence', async () => {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db); migrateSequences(db); seedOffers(db, [T])
  const state = new URL(startOAuth(db, T, { env: oauthEnv, now: NOW })).searchParams.get('state')!
  const idToken = 'x.' + Buffer.from(JSON.stringify({ email: 'me@acme.example', email_verified: true })).toString('base64url') + '.y'
  await completeOAuth(db, T, 'c', state, { env: oauthEnv, master, now: NOW, fetchImpl: (async () => json({ refresh_token: fixtureRefreshToken, scope: `https://www.googleapis.com/auth/gmail.send ${GMAIL_READ_SCOPE}`, id_token: idToken })) as unknown as typeof fetch })
  saveSettings(db, T, { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1' })
  acceptReadConsent(db, T)
  const sent: string[] = []
  let tokenCalls = 0
  const fetchImpl = (async (u: unknown) => {
    const url = String(u)
    if (url.includes('oauth2')) {
      tokenCalls++
      if (tokenCalls === 2) db.prepare('DELETE FROM sequence_settings WHERE tenant_id = ?').run(T)
      return json({ access_token: fixtureAccessToken })
    }
    if (url.includes('/threads/')) return json({ messages: [] })
    if (url.includes('messages?q=')) return json({ messages: [] })
    return json({}, 404)
  }) as unknown as typeof fetch
  const d: Deps & { flags: Record<string, string> } = { env: oauthEnv, master, now: NOW, fetchImpl, flags: { SEQUENCES_ENABLED: '1' }, sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: `gm${sent.length}`, threadId: 'thread-1' } }) as never }
  await designatedAsync(async () => {
    setTestAddresses(db, T, [TEST_INBOX])
    const job = createJob(db, T, { business_name: 'Acme', industry: 'x', location: 'y' })
    db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
    const lead = randomBytes(12).toString('hex'), mid = randomBytes(12).toString('hex')
    db.prepare('INSERT INTO leads (id,scan_job_id,company,contact,signal,source_url,evidence_excerpt,confidence) VALUES (?,?,?,?,?,?,?,?)').run(lead, job, 'Acme', TEST_INBOX, 'Hiring roofers', 'https://acme.example/jobs', 'Hiring roofers', 90)
    db.prepare("UPDATE leads SET human_confirmed_at=1800000000, human_confirmed_from='test_review' WHERE id = ?").run(lead)
    db.prepare("INSERT INTO outreach_messages (id,tenant_id,lead_id,to_email,subject,body,test) VALUES (?,?,?,?,'A quick question','This is a draft message for review.',1)").run(mid, T, lead, TEST_INBOX)
    const seq = createSequence(db, T, mid)
    approveSequence(db, T, seq, (mId: string) => approve(db, T, mId, true), NOW)
    await sendMessage(db, T, mid, d) // first touch: allowlist intact (token call 1)
    assert.equal(sent.length, 1)
    const r = await runSequences(db, T, '', { ...d, now: NOW + 3 * 86400 }) // step 2: revoked mid-await (token call 2)
    assert.equal(r.sent, 0)
    assert.equal(sent.length, 1, 'the step after the revocation must never reach Gmail')
    assert.equal((db.prepare('SELECT stop_reason FROM sequences WHERE id = ?').get(seq) as { stop_reason: string }).stop_reason, 'personal_email')
    assert.deepEqual(db.prepare('SELECT status, claimed_at FROM sequence_steps WHERE sequence_id = ? AND step = 2').get(seq), { status: 'approved', claimed_at: null })
  })
})

// The launch calibration integration check is a send too: for the designated tenant it may
// address only the approved test inbox, whatever mailbox is connected. These fixtures REACH the
// send branch: accepted policy, autopilot enabled under the current consent, connected mailbox
// exactly the policy sender. The non-designated positive control proves the branch is reached;
// the designated cases prove the gate.
async function calibrationFixture(mailbox: string) {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateReplies(db); migrateSequences(db); seedOffers(db, [T])
  db.exec('DROP TRIGGER IF EXISTS leads_only_while_running')
  const state = new URL(startOAuth(db, T, { env: oauthEnv, now: NOW })).searchParams.get('state')!
  const idToken = 'x.' + Buffer.from(JSON.stringify({ email: mailbox, email_verified: true })).toString('base64url') + '.y'
  await completeOAuth(db, T, 'c', state, { env: oauthEnv, master, now: NOW, fetchImpl: (async () => json({ refresh_token: fixtureRefreshToken, scope: `https://www.googleapis.com/auth/gmail.send ${GMAIL_READ_SCOPE}`, id_token: idToken })) as unknown as typeof fetch })
  saveSettings(db, T, { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1' })
  enable(db, T, { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 20 })
  const job = createJob(db, T, { business_name: 'Acme', industry: 'x', location: 'y' })
  db.prepare("UPDATE scan_jobs SET status = 'running' WHERE id = ?").run(job)
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job)
  // policy sender and test inbox are the connected mailbox (the only inbox a policy accepts)
  const pol = { version: LAUNCH_POLICY_VERSION, sender: mailbox, audience: { playIds: [job] }, exclusions: { domains: ['customer.example'], emails: [] }, dailyCap: 20, spendCapUsd: 25, claims: { mayStatePrice: true, benchmarkUrls: [] }, stops: { pauseOnAnyReply: true, maxBounceRate: 0.05 }, testInbox: mailbox }
  assert.deepEqual(acceptLaunchPolicy(db, T, pol as never, NOW), { ok: true })
  const sent: string[] = []
  const to = () => sent.map(r => /^To: (.*)$/m.exec(Buffer.from(r, 'base64url').toString())?.[1])
  const fetchImpl = (async (u: unknown) => (String(u).includes('oauth2') || String(u).includes('token') ? json({ access_token: fixtureAccessToken }) : json({}, 404))) as unknown as typeof fetch
  const d = { flags: { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1' }, env: oauthEnv, master, now: NOW, baseUrl: 'https://app.test', fetchImpl, sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'g' + sent.length } }) as never }
  return { db, sent, to, d }
}

test('calibration: a non-designated tenant integration check sends exactly one launch check (positive control)', async () => {
  const { db, sent, to, d } = await calibrationFixture('me@acme.example')
  await runCalibration(db, T, 'Acme', d as never)
  assert.equal(sent.length, 1, 'the fixture must reach the integration-check send branch')
  assert.deepEqual(to(), ['me@acme.example'])
})

test('calibration: the designated tenant integration check is gated to the approved test inbox', async () => {
  const { db, sent, d } = await calibrationFixture('me@acme.example')
  await designatedAsync(async () => {
    setTestAddresses(db, T, [TEST_INBOX])
    await runCalibration(db, T, 'Acme', d as never)
    assert.equal(sent.length, 0, 'the integration check may not send to a non-approved inbox for the designated tenant')
  })
})

test('calibration: the designated tenant with the approved self-inbox policy sends exactly one launch check', async () => {
  const { db, sent, to, d } = await calibrationFixture(TEST_INBOX)
  await designatedAsync(async () => {
    setTestAddresses(db, T, [TEST_INBOX])
    await runCalibration(db, T, 'Acme', d as never)
    assert.equal(sent.length, 1)
    assert.deepEqual(to(), [TEST_INBOX])
  })
})

test('calibration: a missing allowlist row holds the designated tenant launch check, fail closed', async () => {
  const { db, sent, d } = await calibrationFixture(TEST_INBOX)
  await designatedAsync(async () => {
    await runCalibration(db, T, 'Acme', d as never)
    assert.equal(sent.length, 0)
  })
})

// The calibration gate is re-proved after the token await too: an allowlist narrowed while the
// check waits on the token stops it before Gmail, same TOCTOU class as the other send paths.
test('calibration: allowlist revocation during the token await stops the launch check', async () => {
  const { db, sent, d } = await calibrationFixture(TEST_INBOX)
  const revokingFetch = (async (u: unknown) => {
    if (String(u).includes('oauth2') || String(u).includes('token')) {
      db.prepare('DELETE FROM sequence_settings WHERE tenant_id = ?').run(T)
      return json({ access_token: fixtureAccessToken })
    }
    return json({}, 404)
  }) as unknown as typeof fetch
  await designatedAsync(async () => {
    setTestAddresses(db, T, [TEST_INBOX])
    await runCalibration(db, T, 'Acme', { ...d, fetchImpl: revokingFetch } as never)
    assert.equal(sent.length, 0, 'the launch check after the revocation must never reach Gmail')
  })
})

// The recipient gate must not mask the evidence guard for the designated tenant: an approved
// self-inbox draft whose lead evidence is withdrawn is still refused for the evidence reason.
test('designated tenant: evidence withdrawal still refuses an approved self-inbox draft', async () => {
  const db = setup()
  await connect(db, T)
  saveSettings(db, T, { sender_name: 'Pat Smith', postal_address: '1 King St W, Toronto ON M5H 1A1, Canada' })
  designated(() => {
    setTestAddresses(db, T, [TEST_INBOX])
    const lead = addLead(db, T, TEST_INBOX)
    const id = createDraft(db, T, lead, 'Acme')
    approve(db, T, id)
    // an ordinary message (fixture drafts to the approved inbox are test=1, which the evidence gate exempts by design)
    db.prepare('UPDATE outreach_messages SET test = 0 WHERE id = ?').run(id)
    db.prepare('UPDATE leads SET human_confirmed_at = NULL, confidence = NULL WHERE id = ?').run(lead)
    const reason = sendBlockReason(db, T, id, { skipAccount: true })
    assert.ok(reason === 'lead_evidence_withdrawn' || reason === 'lead_currentness_unconfirmed', `expected the evidence/currentness guard, got ${reason}`)
  })
})

// The same revocation during a follow-up's token await: the follow-up is unclaimed (its claim
// row is deleted, nothing stuck in 'sending') and Gmail is never called.
test('follow-up: allowlist revocation during the token await stops the send and cleans the claim', async () => {
  const db = new Database(':memory:')
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateReplies(db); migrateSequences(db); migrateLedger(db); seedOffers(db, [T])
  await connect(db, T)
  saveSettings(db, T, { sender_name: 'Pat', postal_address: '1 King St W, Toronto ON M5H 1A1' })
  enable(db, T, { version: CONSENT_VERSION, attestations: [...ATTESTATIONS], daily_cap: 20 })
  db.prepare('UPDATE autopilot_settings SET followups_enabled = 1 WHERE tenant_id = ?').run(T)
  const sent: string[] = []
  const fetchImpl = (async (u: unknown) => {
    if (String(u).includes('oauth2') || String(u).includes('token')) {
      // the operator narrows the allowlist while the send path waits on the token
      db.prepare('DELETE FROM sequence_settings WHERE tenant_id = ?').run(T)
      return json({ access_token: fixtureAccessToken })
    }
    return json({}, 404)
  }) as unknown as typeof fetch
  const d = { flags: { AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1' }, env: oauthEnv, master, now: NOW, baseUrl: 'https://app.test', fetchImpl, sendFn: (async (_t: string, raw: string) => { sent.push(raw); return { id: 'gm1', threadId: 'th1' } }) as never }
  await designatedAsync(async () => {
    setTestAddresses(db, T, [TEST_INBOX])
    const lead = addLead(db, T, TEST_INBOX)
    db.prepare("INSERT INTO outreach_messages (id,tenant_id,lead_id,to_email,subject,body,test,status,thread_id) VALUES ('m1',?,?,?,'A quick question','This is the original first-touch message body.',1,'sent','th1')").run(T, lead, TEST_INBOX)
    db.prepare("INSERT INTO followup_threads (tenant_id, thread_id, lead_id, to_email, root_message_id, last_activity_at, last_lead_reply_at, followups_sent) VALUES (?, 'th1', ?, ?, 'root', ?, ?, 0)").run(T, lead, TEST_INBOX, NOW - 30 * 86400, NOW - 30 * 86400)
    db.prepare("INSERT INTO consent_ledger (id, tenant_id, contact, channel, scope, basis, evidence_ref, granted_at, expires_at) VALUES ('c1', ?, ?, 'email', 'followup', 'reply_interest', 'gmail:x', ?, ?)").run(T, TEST_INBOX, NOW - 86400, NOW + 90 * 86400)
    const r = await runFollowups(db, T, 'Acme', d as never)
    assert.equal(r.sent, 0)
    assert.equal(sent.length, 0, 'the follow-up after the revocation must never reach Gmail')
    assert.equal((db.prepare('SELECT count(*) AS n FROM followup_messages WHERE tenant_id = ?').get(T) as { n: number }).n, 0, 'the claim row is cleaned up, nothing stuck sending')
  })
})
