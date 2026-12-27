import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { syncMailboxReplies } from '../lib/email/imap-monitor.ts'
import { acceptReadConsent, revokeReadConsent } from '../lib/outreach/replies.ts'
import { setTestAddresses, testAddresses } from '../lib/outreach/sequences.ts'
import { isSuppressed, recipientAllowed, saveSettings, SENDING_STALE_S, unsubscribeByToken } from '../lib/outreach/service.ts'
import { WORKSPACE_DDL } from '../lib/workspaces.ts'
import { ownedInboxCheck } from '../scripts/owned-inbox-check.mts'
import { ADDRESS, connect, imapServer, lookup, MAILBOX, master, NOW, reply, setup } from './helpers/imap-mailbox.ts'

const originalInbox = 'original-check@inbox.example'
const recipient = 'mailbox-check@inbox.example'
const check = { workspace: 'A', sender: MAILBOX.username }

async function workspace(t: TestContext, inbox: string) {
  const settings = { OUTREACH_TEST_TENANT_ID: 'A', OUTREACH_TEST_INBOX: inbox }
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const db = setup()
  t.after(() => { db.close() })
  db.exec(WORKSPACE_DDL)
  db.prepare("INSERT INTO organizations (id, kind, created_by, created_at) VALUES (?, 'personal', ?, ?)").run('A', 'A', NOW)
  await connect(db)
  acceptReadConsent(db, 'A')
  saveSettings(db, 'A', { sender_name: 'Mailbox check', postal_address: ADDRESS })
  setTestAddresses(db, 'A', [inbox])
  return db
}

// The mailbox acceptance requires a real send record, a reply matched to it, and an effective unsubscribe.
test('#2122 the owned-inbox draft uses the tracked send, IMAP and unsubscribe path', async t => {
  const db = await workspace(t, recipient)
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

test('#2122 the operator can use only the sole shared test address and cannot send an ordinary draft', async t => {
  const db = await workspace(t, originalInbox)
  assert.deepEqual([recipientAllowed(db, 'A', originalInbox), recipientAllowed(db, 'A', recipient)], [true, false])
  await assert.rejects(ownedInboxCheck(db, { ...check, workspace: 'B' }), /test_tenant_recipient/)
  await assert.rejects(ownedInboxCheck(db, { ...check, sender: 'another@inbox.example' }), /sender_changed/)
  assert.equal(db.prepare('SELECT count(*) FROM outreach_messages').pluck().get(), 0)

  const original = '9'.repeat(24)
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES ('ordinary', 'A', 'Northside', 'construction', 'Toronto', 'running')").run()
  db.prepare("INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url) VALUES ('lead', 'ordinary', 'Northside', ?, 'Hiring', 'https://northside.example/jobs')").run(recipient)
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body) VALUES (?, 'A', 'lead', ?, 'Hiring note', 'I saw your team is hiring for the spring.')").run(original, recipient)

  const dir = mkdtempSync(join(tmpdir(), 'owned-inbox-check-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'mailbox.sqlite')
  const previous = testAddresses(db, 'A')
  setTestAddresses(db, 'A', [originalInbox, recipient])
  await db.backup(path)
  const command = (...args: string[]) => spawnSync(process.execPath, [
    '--experimental-strip-types', '--no-warnings', '--import', new URL('./helpers/net-fence.ts', import.meta.url).href,
    fileURLToPath(new URL('../scripts/owned-inbox-check.mts', import.meta.url)), ...args, '--workspace', 'A',
  ], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: '', DB_PATH: path, OUTREACH_TEST_INBOX: recipient, OUTREACH_TEST_SENDER: check.sender }, timeout: 30_000 })
  const both = command('prepare')
  assert.equal(both.status, 1)
  assert.equal(both.stderr.trim(), 'test_tenant_recipient')

  const swap = new Database(path)
  try {
    assert.equal(swap.prepare('SELECT count(*) FROM outreach_messages').pluck().get(), 1)
    setTestAddresses(swap, 'A', [recipient])
    assert.deepEqual([recipientAllowed(swap, 'A', originalInbox), recipientAllowed(swap, 'A', recipient)], [false, false])
  } finally { swap.close() }

  const prepared = command('prepare')
  assert.equal(prepared.status, 0, prepared.stderr)
  const { draft, status } = JSON.parse(prepared.stdout) as { draft: string; status: string }
  assert.equal(status, 'draft')
  const repeat = command('prepare')
  assert.equal(repeat.status, 0, repeat.stderr)
  assert.deepEqual(JSON.parse(repeat.stdout), { draft, status: 'draft' })
  const refused = command('send', '--draft', original)
  assert.equal(refused.status, 1, refused.stderr)
  assert.equal(refused.stderr.trim(), 'not_a_mailbox_check_draft')

  const after = new Database(path)
  try {
    assert.deepEqual(after.prepare('SELECT id, to_email, status, test FROM outreach_messages ORDER BY test').all(), [
      { id: original, to_email: recipient, status: 'draft', test: 0 },
      { id: draft, to_email: recipient, status: 'draft', test: 1 },
    ])
    assert.deepEqual([recipientAllowed(after, 'A', originalInbox), recipientAllowed(after, 'A', recipient)], [false, false])
    setTestAddresses(after, 'A', previous)
    assert.deepEqual([recipientAllowed(after, 'A', originalInbox), recipientAllowed(after, 'A', recipient)], [true, false])
  } finally { after.close() }
  t.diagnostic('Two allowlist entries blocked the command. With only the alternate saved, the app had no eligible recipient, and the command reused one draft and refused the ordinary draft. Restoring the allowlist restored only the app’s usual recipient.')
})

test('#2122 interrupted sends hold the mailbox check without mutating another workspace', async t => {
  const db = await workspace(t, recipient)
  const draft = await ownedInboxCheck(db, check)
  const insert = db.prepare(`INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, claimed_at)
    VALUES (?, ?, 'earlier-lead', ?, 'Earlier send', 'An earlier send that was interrupted.', 'sending', ?)`)
  for (const tenant of ['A', 'B']) insert.run(`interrupted-${tenant}`, tenant, recipient, NOW - SENDING_STALE_S - 1)
  const read = db.prepare('SELECT * FROM outreach_messages WHERE id = ?')
  const other = read.get('interrupted-B')
  let connections = 0
  await assert.rejects(ownedInboxCheck(db, { ...check, draft: draft.id }, { master, now: NOW, smtp: {
    lookup,
    connect: () => {
      connections++
      return { close: () => {}, sendMail: async m => ({ accepted: [m.envelope.to], messageId: '<accepted@mailhost.example>' }) }
    },
  } }), /already_uncertain/)
  assert.equal(connections, 0)
  assert.deepEqual(db.prepare('SELECT status, error FROM outreach_messages WHERE id = ?').get('interrupted-A'), {
    status: 'uncertain', error: 'send_interrupted',
  })
  assert.deepEqual(read.get('interrupted-B'), other)
  t.diagnostic('The current workspace’s interrupted send became uncertain and blocked delivery. The other workspace’s row did not change.')
})

for (const { name, change, reason } of [
  { name: 'the shared allowlist grows', change: (db: Database.Database) => setTestAddresses(db, 'A', [originalInbox, recipient]), reason: 'test_tenant_recipient' },
  { name: 'IMAP consent is revoked', change: (db: Database.Database) => revokeReadConsent(db, 'A'), reason: 'reading_not_enabled' },
]) {
  test(`#2122 the relay is not opened when ${name} during lookup`, async t => {
    const db = await workspace(t, recipient)
    const draft = await ownedInboxCheck(db, check)
    let lookedUp = false, connections = 0
    await assert.rejects(ownedInboxCheck(db, { ...check, draft: draft.id }, { master, now: NOW, smtp: {
      lookup: async () => {
        lookedUp = true
        change(db)
        return lookup()
      },
      connect: () => {
        connections++
        return { close: () => {}, sendMail: async m => ({ accepted: [m.envelope.to], messageId: '<accepted@mailhost.example>' }) }
      },
    } }), { code: reason })
    assert.equal(lookedUp, true)
    assert.equal(connections, 0)
    assert.deepEqual(db.prepare('SELECT status, error, claimed_at, smtp_message_id FROM outreach_messages WHERE id = ?').get(draft.id), {
      status: 'approved', error: reason, claimed_at: null, smtp_message_id: null,
    })
    t.diagnostic(`The lookup completed after ${name}; the command refused with ${reason} before opening SMTP.`)
  })
}
