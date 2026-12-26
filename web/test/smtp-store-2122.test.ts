import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { exportTenant } from '../lib/tenant/lifecycle.ts'
import { bothEngines } from './helpers/engines.ts'

test('SMTP storage isolates workspaces, encrypts credentials and invalidates replaced connection IDs', async () => {
  const { migrateSmtpMailboxes, saveSmtpMailbox, smtpMailboxStatus, loadSmtpMailbox } = await import('../lib/email/smtp-store.ts')
  const raw = new Database(':memory:')
  try {
    raw.exec("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('a'), ('b')")
    migrateSmtpMailboxes(raw)
    migrateSmtpMailboxes(raw)
    const db = sqliteDb(raw)
    const master = Buffer.alloc(32, 7)
    const mailbox = { host: 'mail.example.net', port: 587, username: 'owner@example.net', password: 'test app password' }
    const first = await saveSmtpMailbox(db, 'a', mailbox, master)
    assert.deepEqual(await smtpMailboxStatus(db, 'a'), { id: first, host: mailbox.host, port: mailbox.port, username: mailbox.username })
    assert.equal(await smtpMailboxStatus(db, 'b'), null)
    assert.equal(await loadSmtpMailbox(db, 'b', first, master), null)
    assert.deepEqual(await loadSmtpMailbox(db, 'a', first, master), mailbox)
    const second = await saveSmtpMailbox(db, 'a', { ...mailbox, password: 'replacement' }, master)
    assert.notEqual(first, second)
    assert.equal(await loadSmtpMailbox(db, 'a', first, master), null)
    assert.equal((await loadSmtpMailbox(db, 'a', second, master))?.password, 'replacement')

    const b = await saveSmtpMailbox(db, 'b', mailbox, master)
    const row = raw.prepare('SELECT smtp_password_encrypted AS ciphertext FROM mailbox_connections WHERE id = ?').get(second) as { ciphertext: string }
    assert.ok(!row.ciphertext.includes('replacement'))
    raw.prepare('UPDATE mailbox_connections SET smtp_password_encrypted = ? WHERE id = ?').run(row.ciphertext, b)
    await assert.rejects(loadSmtpMailbox(db, 'b', b, master))
  } finally {
    raw.close()
  }
})

test('#2122 incoming-mail settings are saved with the mailbox under their own key, scoped to the workspace, and the read position stays only with the same mailbox', async () => {
  const { migrateSmtpMailboxes, saveSmtpMailbox, imapMailboxStatus, smtpMailboxStatus, removeImapSettings } = await import('../lib/email/smtp-store.ts')
  const { imapCredentials, imapReadingMailbox, recordImapRead, smtpCredentials } = await import('../lib/outreach/mailbox.ts')
  const raw = new Database(':memory:')
  try {
    // a store created before the read-position columns existed gains them, and keeps its row
    raw.exec(`CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('a'), ('b');
      CREATE TABLE mail_read_consent (tenant_id TEXT PRIMARY KEY, version TEXT NOT NULL, accepted_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE mailbox_connections (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK (provider IN ('smtp', 'gmail', 'outlook')), smtp_host TEXT, smtp_port INTEGER, smtp_username TEXT, smtp_password_encrypted TEXT,
        imap_host TEXT, imap_port INTEGER, imap_username TEXT, imap_password_encrypted TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (tenant_id, provider));
      INSERT INTO mailbox_connections (id, tenant_id, provider, created_at, updated_at) VALUES ('old', 'b', 'smtp', 'x', 'x')`)
    migrateSmtpMailboxes(raw)
    migrateSmtpMailboxes(raw)
    assert.deepEqual(raw.prepare("SELECT id, imap_last_uid, imap_state FROM mailbox_connections").all(), [{ id: 'old', imap_last_uid: null, imap_state: null }])
    const db = sqliteDb(raw)
    const master = Buffer.alloc(32, 7)
    const mailbox = { host: 'mail.example.net', port: 587, username: 'owner@example.net', password: 'test app password', imap: { host: 'imap.example.net', port: 993 } }
    const { READ_CONSENT_VERSION } = await import('../lib/outreach/read-consent.ts')
    raw.prepare('INSERT INTO mail_read_consent (tenant_id, version) VALUES (?, ?)').run('a', READ_CONSENT_VERSION)
    const first = await saveSmtpMailbox(db, 'a', mailbox, master)
    // the status the page shows is unchanged, and the incoming server is reported apart from it, without any sign-in
    assert.deepEqual(await smtpMailboxStatus(db, 'a'), { id: first, host: mailbox.host, port: mailbox.port, username: mailbox.username })
    assert.deepEqual(await imapMailboxStatus(db, 'a'), { host: 'imap.example.net', port: 993, state: null, state_at: null, read_at: null })
    assert.equal(await imapMailboxStatus(db, 'b'), null)
    const row = raw.prepare('SELECT smtp_password_encrypted AS smtp, imap_password_encrypted AS imap FROM mailbox_connections WHERE id = ?').get(first) as { smtp: string; imap: string }
    assert.ok(!row.imap.includes('test app password'))
    assert.notEqual(row.imap, row.smtp)
    assert.deepEqual(imapCredentials(raw, 'a', first, master), { host: 'imap.example.net', port: 993, username: 'owner@example.net', password: 'test app password' })
    assert.equal(imapCredentials(raw, 'b', first, master), null) // another workspace cannot load it
    // each ciphertext opens only as what it was sealed as
    raw.prepare('UPDATE mailbox_connections SET smtp_password_encrypted = imap_password_encrypted WHERE id = ?').run(first)
    assert.throws(() => smtpCredentials(raw, 'a', first, master))
    raw.prepare('UPDATE mailbox_connections SET smtp_password_encrypted = ? WHERE id = ?').run(row.smtp, first)

    assert.equal(recordImapRead(raw, 'a', first, { state: 'ok', now: 100, cursor: { uidValidity: 5, lastUid: 40 }, complete: true }), true)
    assert.equal(recordImapRead(raw, 'b', first, { state: 'failed', now: 150, cursor: { uidValidity: 5, lastUid: 90 } }), false) // not this workspace's connection
    recordImapRead(raw, 'a', first, { state: 'timeout', now: 200, cursor: { uidValidity: 5, lastUid: 12 } }) // the position never moves back
    assert.deepEqual(imapReadingMailbox(raw, 'a'), { id: first, host: 'imap.example.net', port: 993, email: 'owner@example.net', uidValidity: 5, lastUid: 40, readAt: 100 })
    assert.deepEqual(await imapMailboxStatus(db, 'a'), { host: 'imap.example.net', port: 993, state: 'timeout', state_at: 200, read_at: 100 })
    // the same mailbox connected again is a new connection that reads on from where the old one stopped; the old id writes nothing
    const second = await saveSmtpMailbox(db, 'a', mailbox, master)
    assert.deepEqual(imapReadingMailbox(raw, 'a'), { id: second, host: 'imap.example.net', port: 993, email: 'owner@example.net', uidValidity: 5, lastUid: 40, readAt: 100 })
    assert.equal(recordImapRead(raw, 'a', first, { state: 'ok', now: 300, cursor: { uidValidity: 5, lastUid: 41 }, complete: true }), false)
    assert.equal(imapCredentials(raw, 'a', first, master), null)
    // saved again without naming the incoming server (the app password was rotated, say): reading is NOT silently turned
    // off. The saved server is kept and the new password is sealed for it under the new connection.
    const third = await saveSmtpMailbox(db, 'a', { host: mailbox.host, port: mailbox.port, username: mailbox.username, password: 'rotated password' }, master)
    assert.deepEqual(await imapMailboxStatus(db, 'a'), { host: 'imap.example.net', port: 993, state: null, state_at: null, read_at: 100 })
    assert.deepEqual(imapCredentials(raw, 'a', third, master), { host: 'imap.example.net', port: 993, username: 'owner@example.net', password: 'rotated password' })
    // turning it off is its own action, bound to the connection shown: a stale id or another workspace removes nothing
    assert.equal(await removeImapSettings(db, 'a', second), false)
    assert.equal(await removeImapSettings(db, 'b', third), false)
    assert.notEqual(await imapMailboxStatus(db, 'a'), null)
    assert.equal(await removeImapSettings(db, 'a', third), true)
    assert.deepEqual(await smtpMailboxStatus(db, 'a'), { id: third, host: mailbox.host, port: mailbox.port, username: mailbox.username }) // sending is untouched
    assert.equal(await imapMailboxStatus(db, 'a'), null)
    assert.equal(imapReadingMailbox(raw, 'a'), null)
    assert.deepEqual(raw.prepare("SELECT imap_host, imap_username, imap_password_encrypted FROM mailbox_connections WHERE tenant_id = 'a'").get(), { imap_host: null, imap_username: null, imap_password_encrypted: null })
  } finally {
    raw.close()
  }
})

test('the application SQLite loader creates and preserves the SMTP mailbox table', async () => {
  const { migrateAllSqlite } = await import('../lib/db/sqlite-migrations.ts')
  const raw = new Database(':memory:')
  try {
    migrateAllSqlite(raw)
    raw.prepare("INSERT INTO users (id, email, password_hash, salt, created_at) VALUES ('a', 'a@example.net', 'hash', 'salt', 1)").run()
    raw.prepare("INSERT INTO mailbox_connections (id, tenant_id, provider, created_at, updated_at) VALUES ('connection', 'a', 'smtp', 'now', 'now')").run()
    migrateAllSqlite(raw)
    assert.deepEqual(raw.prepare('SELECT id FROM mailbox_connections').all(), [{ id: 'connection' }])
  } finally {
    raw.close()
  }
})

test('SMTP storage upgrades the previously named owner column and retains existing connections', async () => {
  const { migrateSmtpMailboxes, smtpMailboxStatus } = await import('../lib/email/smtp-store.ts')
  const raw = new Database(':memory:')
  try {
    raw.exec("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES ('a'), ('b')")
    raw.exec(`CREATE TABLE mailbox_connections (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL, smtp_host TEXT, smtp_port INTEGER, smtp_username TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (workspace_id, provider)
    )`)
    raw.prepare("INSERT INTO mailbox_connections (id, workspace_id, provider, smtp_host, smtp_port, smtp_username, created_at, updated_at) VALUES ('old', 'a', 'smtp', 'mail.example.net', 587, 'a@example.net', 'now', 'now')").run()

    migrateSmtpMailboxes(raw)
    migrateSmtpMailboxes(raw)

    assert.equal(raw.prepare('SELECT tenant_id FROM mailbox_connections WHERE id = ?').pluck().get('old'), 'a')
    assert.equal((await smtpMailboxStatus(sqliteDb(raw), 'a'))?.id, 'old')
    assert.equal(await smtpMailboxStatus(sqliteDb(raw), 'b'), null)
    raw.prepare('DELETE FROM users WHERE id = ?').run('a')
    assert.equal(await smtpMailboxStatus(sqliteDb(raw), 'a'), null)
  } finally {
    raw.close()
  }
})


bothEngines('mailbox migration supports workspace isolation and owner deletion', async ({ db }) => {
  const { disconnectSmtpMailbox, loadSmtpMailbox, saveSmtpMailbox, smtpMailboxStatus } = await import('../lib/email/smtp-store.ts')
  for (const id of ['a', 'b']) {
    await db.run('INSERT INTO users (id, email, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)', [id, id + '@example.net', 'hash', 'salt', 1])
  }
  const master = Buffer.alloc(32, 7)
  const mailbox = { host: 'mail.example.net', port: 587, username: 'a@example.net', password: 'test app password' }
  const id = await saveSmtpMailbox(db, 'a', mailbox, master)
  assert.deepEqual(await loadSmtpMailbox(db, 'a', id, master), mailbox)
  assert.equal(await loadSmtpMailbox(db, 'b', id, master), null)
  assert.equal(await disconnectSmtpMailbox(db, 'b', id), false)
  assert.equal((await smtpMailboxStatus(db, 'a'))?.id, id)
  const snapshot = await exportTenant(db, 'a')
  assert.equal(snapshot.tables.mailbox_connections?.[0]?.smtp_password_encrypted, '[redacted: stored credential]')
  await db.run('DELETE FROM users WHERE id = ?', ['a'])
  assert.equal(await smtpMailboxStatus(db, 'a'), null)
})

test('#2122 the saved incoming server is kept for the same address only: another address never signs in to the old provider', async () => {
  const { migrateSmtpMailboxes, saveSmtpMailbox, savedIncoming, imapMailboxStatus } = await import('../lib/email/smtp-store.ts')
  const raw = new Database(':memory:')
  raw.exec("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users (id) VALUES ('a')")
  migrateSmtpMailboxes(raw)
  const db = sqliteDb(raw), master = randomBytes(32)
  const box = { host: 'mail.example.net', port: 587, username: 'owner@example.net', password: 'x' }
  await saveSmtpMailbox(db, 'a', { ...box, imap: { host: 'imap.example.net', port: 993 } }, master)
  assert.deepEqual(await savedIncoming(db, 'a', ' Owner@example.net'), { host: 'imap.example.net', port: 993 })
  assert.equal(await savedIncoming(db, 'a', 'owner@other.example'), null)
  await saveSmtpMailbox(db, 'a', { ...box, username: 'owner@other.example' }, master)
  assert.equal(await imapMailboxStatus(db, 'a'), null)
  const route = readFileSync(new URL('../app/api/settings/smtp/route.ts', import.meta.url), 'utf8')
  assert.match(route, /connectMailbox\(await getDb\(\), user\.tenantId, body\)/)
  const connect = readFileSync(new URL('../lib/email/connect-mailbox.ts', import.meta.url), 'utf8')
  assert.match(connect, /typed \?\? \(await savedIncoming\(db, workspaceId, mailbox\.username\)\)/)
})

test('#2122 two processes adding the read-position columns at the same time both start', async () => {
  const { migrateSmtpMailboxes } = await import('../lib/email/smtp-store.ts')
  const raw = new Database(':memory:')
  raw.exec('CREATE TABLE users (id TEXT PRIMARY KEY)')
  migrateSmtpMailboxes(raw)
  // what the slower process saw before the faster one added them
  const behind = { exec: raw.exec.bind(raw), pragma: () => [{ name: 'id' }, { name: 'tenant_id' }] } as unknown as Database.Database
  assert.doesNotThrow(() => migrateSmtpMailboxes(behind))
  // any other failure is still a failure
  const broken = { exec: (sql: string) => { if (sql.includes('ALTER')) throw new Error('disk I/O error') }, pragma: () => [{ name: 'id' }] } as unknown as Database.Database
  assert.throws(() => migrateSmtpMailboxes(broken), /disk I\/O error/)
})
