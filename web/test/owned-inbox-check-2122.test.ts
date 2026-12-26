import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { syncMailboxReplies } from '../lib/email/imap-monitor.ts'
import { acceptReadConsent } from '../lib/outreach/replies.ts'
import { setTestAddresses } from '../lib/outreach/sequences.ts'
import { isSuppressed, recipientAllowed, saveSettings, TEST_INBOX, unsubscribeByToken, withMailboxCheckRecipient } from '../lib/outreach/service.ts'
import { WORKSPACE_DDL } from '../lib/workspaces.ts'
import { ownedInboxCheck } from '../scripts/owned-inbox-check.mts'
import { ADDRESS, connect, imapServer, lookup, MAILBOX, master, NOW, reply, setup } from './helpers/imap-mailbox.ts'

const recipient = 'mailbox-check@inbox.example'
const check = { workspace: 'A', sender: MAILBOX.username, recipient }

async function workspace(t: TestContext) {
  const previous = process.env.OUTREACH_TEST_TENANT_ID
  process.env.OUTREACH_TEST_TENANT_ID = 'A'
  t.after(() => {
    if (previous === undefined) delete process.env.OUTREACH_TEST_TENANT_ID
    else process.env.OUTREACH_TEST_TENANT_ID = previous
  })
  const db = setup()
  t.after(() => { db.close() })
  db.exec(WORKSPACE_DDL)
  db.prepare("INSERT INTO organizations (id, kind, created_by, created_at) VALUES (?, 'personal', ?, ?)").run('A', 'A', NOW)
  await connect(db)
  acceptReadConsent(db, 'A')
  saveSettings(db, 'A', { sender_name: 'Mailbox check', postal_address: ADDRESS })
  setTestAddresses(db, 'A', [TEST_INBOX, recipient])
  return db
}

// The mailbox acceptance requires a real send record, a reply matched to it, and an effective unsubscribe.
test('#2122 the owned-inbox draft uses the tracked send, IMAP and unsubscribe path', async t => {
  const db = await workspace(t)
  const draft = await ownedInboxCheck(db, check)
  assert.equal(draft.status, 'draft')
  assert.deepEqual(await ownedInboxCheck(db, check), draft)
  assert.deepEqual(db.prepare('SELECT status, test, to_email FROM outreach_messages').get(), { status: 'draft', test: 1, to_email: recipient })
  assert.equal(db.prepare('SELECT count(*) FROM sequences').pluck().get(), 0)

  const messages: { from: string; to: string; raw: string }[] = []
  const sent = await ownedInboxCheck(db, { ...check, draft: draft.id }, { master, now: NOW, baseUrl: 'https://app.test', smtp: {
    lookup,
    connect: () => ({ close: () => {}, sendMail: async m => {
      messages.push({ ...m.envelope, raw: m.raw.toString('utf8') })
      return { accepted: [m.envelope.to], messageId: '<accepted@mailhost.example>' }
    } }),
  } })
  assert.deepEqual(sent, { id: draft.id, status: 'sent' })
  assert.deepEqual(messages.map(({ from, to }) => ({ from, to })), [{ from: check.sender, to: recipient }])
  const raw = messages[0].raw
  const messageId = /^Message-ID: (<[^>]+>)/im.exec(raw)?.[1]
  const unsubscribe = /^List-Unsubscribe: <([^>]+)>/im.exec(raw)?.[1]
  assert.ok(messageId && unsubscribe)
  assert.equal(db.prepare('SELECT smtp_message_id FROM outreach_messages').pluck().get(), messageId.slice(1, -1))
  await assert.rejects(ownedInboxCheck(db, { ...check, draft: draft.id }), /not_a_draft/)

  const message = reply({ refs: messageId, from: recipient, text: 'I received the mailbox check.' })
  const server = imapServer({ uidValidity: 11, mail: [{ uid: 21, at: NOW + 60, raw: message }] })
  const read = await syncMailboxReplies(db, 'A', { master, now: NOW + 75, lookup, dial: server.dial })
  assert.equal(read.error, undefined)
  assert.equal(read.replies, 1)
  assert.deepEqual(db.prepare('SELECT outreach_message_id, excerpt FROM inbound_messages').get(), {
    outreach_message_id: draft.id, excerpt: 'I received the mailbox check.',
  })
  assert.equal(isSuppressed(db, 'A', recipient), false)
  assert.equal(unsubscribeByToken(db, new URL(unsubscribe).searchParams.get('t') ?? '', master), true)
  assert.equal(isSuppressed(db, 'B', recipient), true)
  t.diagnostic('One labeled draft, one SMTP envelope, one linked IMAP reply, and one real unsubscribe; no sequence.')
})

// The owner approved a swap, not a second eligible inbox or any change to an ordinary draft.
test('#2122 the replacement is limited to the designated operation and cannot send an existing non-check draft', async t => {
  const db = await workspace(t)
  assert.deepEqual([recipientAllowed(db, 'A', TEST_INBOX), recipientAllowed(db, 'A', recipient)], [true, false])
  await assert.rejects(withMailboxCheckRecipient(db, 'A', recipient, async () => {
    await Promise.resolve()
    assert.deepEqual([recipientAllowed(db, 'A', TEST_INBOX), recipientAllowed(db, 'A', recipient)], [false, true])
    throw new Error('check stopped')
  }), /^Error: check stopped$/)
  assert.deepEqual([recipientAllowed(db, 'A', TEST_INBOX), recipientAllowed(db, 'A', recipient)], [true, false])
  await assert.rejects(ownedInboxCheck(db, { ...check, workspace: 'B' }), /test_tenant_recipient/)
  await assert.rejects(ownedInboxCheck(db, { ...check, recipient: 'not-listed@inbox.example' }), /test_tenant_recipient/)
  await assert.rejects(ownedInboxCheck(db, { ...check, recipient: TEST_INBOX }), /test_tenant_recipient/)
  await assert.rejects(ownedInboxCheck(db, { ...check, sender: 'another@inbox.example' }), /sender_changed/)
  assert.equal(db.prepare('SELECT count(*) FROM outreach_messages').pluck().get(), 0)

  const original = '9'.repeat(24)
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES ('ordinary', 'A', 'Northside', 'construction', 'Toronto', 'running')").run()
  db.prepare("INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url) VALUES ('lead', 'ordinary', 'Northside', ?, 'Hiring', 'https://northside.example/jobs')").run(recipient)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, 'A', 'lead', ?, 'Hiring note', 'I saw your team is hiring for the spring.')").run(original, recipient)
  await assert.rejects(ownedInboxCheck(db, { ...check, draft: original }), /not_a_mailbox_check_draft/)
  assert.deepEqual(db.prepare('SELECT id, to_email, status, test FROM outreach_messages').get(), { id: original, to_email: recipient, status: 'draft', test: 0 })
  t.diagnostic('The prior pin was restored after refusal; the ordinary draft was unchanged.')
})
