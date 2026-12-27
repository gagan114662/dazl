import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Db } from '../db/client.ts'
import { decryptSecret, encryptSecret } from '../secrets.ts'
import { tableExists } from '../db/table-exists.ts'

// imap: the mailbox's incoming server (Refs #2122), saved only when the person gave one. dazl signs in to it with the
// same address and app password to read replies and delivery notices; without it the connection only sends.
// Left out, a save keeps the incoming server already stored for the same address (re-saving the sending details, or a new app password, must
// not silently stop reply reading); null clears it. Removing it without a re-save is removeImapSettings.
type Mailbox = { host: string; port: number; username: string; password: string; imap?: { host: string; port: number } | null }
type MailboxStatus = Omit<Mailbox, 'password'> & { id: string }

export function migrateSmtpMailboxes(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mailbox_connections (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL CHECK (provider IN ('smtp', 'gmail', 'outlook')),
      smtp_host TEXT, smtp_port INTEGER, smtp_username TEXT, smtp_password_encrypted TEXT,
      imap_host TEXT, imap_port INTEGER, imap_username TEXT, imap_password_encrypted TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE (tenant_id, provider)
    );
  `)
  const columns = db.pragma('table_info(mailbox_connections)') as { name: string }[]
  if (columns.some(column => column.name === 'workspace_id')) {
    db.exec('ALTER TABLE mailbox_connections RENAME COLUMN workspace_id TO tenant_id')
  }
  // #2122 IMAP reading (PG migration mailbox_imap_cursor): where the last read stopped (the mailbox's UIDVALIDITY and the last UID handled), the
  // state of the last attempt ('ok' or why it failed) with its time, and the time of the last complete read.
  // Another process may add the same column first: that one error means it is there.
  const add = (column: string, run: () => void) => {
    if (columns.some(c => c.name === column)) return
    try { run() } catch (e) { if (!/duplicate column/i.test(String(e))) throw e }
  }
  add('imap_uidvalidity', () => db.exec('ALTER TABLE mailbox_connections ADD COLUMN imap_uidvalidity INTEGER'))
  add('imap_last_uid', () => db.exec('ALTER TABLE mailbox_connections ADD COLUMN imap_last_uid INTEGER'))
  add('imap_state_at', () => db.exec('ALTER TABLE mailbox_connections ADD COLUMN imap_state_at INTEGER'))
  add('imap_read_at', () => db.exec('ALTER TABLE mailbox_connections ADD COLUMN imap_read_at INTEGER'))
  add('imap_state', () => db.exec('ALTER TABLE mailbox_connections ADD COLUMN imap_state TEXT'))
  // which read attempt last started on the connection (PG migration mailbox_imap_attempt): only that one writes the state
  add('imap_attempt', () => db.exec('ALTER TABLE mailbox_connections ADD COLUMN imap_attempt INTEGER'))
}

// The encryption context binds a stored app password to its workspace and connection: it never decrypts under another.
export const smtpCredentialContext = (workspaceId: string, id: string) => `smtp-mailbox:${workspaceId}:${id}`
const context = smtpCredentialContext
// The incoming-server copy of the app password is sealed under its own context: it never decrypts as the SMTP one.
export const imapCredentialContext = (workspaceId: string, id: string) => `imap-mailbox:${workspaceId}:${id}`
// A mailbox connected with Microsoft sign-in (Refs #2402) keeps one secret, Microsoft's refresh token, sealed under its own
// context: it never opens as an app password, and an app password never opens as it.
export const microsoftCredentialContext = (workspaceId: string, id: string) => `microsoft-mailbox:${workspaceId}:${id}`

// The workspace's own mailbox is one row: provider 'smtp' (an app password) or 'outlook' (Microsoft sign-in, Refs #2402).
// Both send over SMTP and are read over IMAP by the same code; only the sign-in differs. Saving one removes the other in
// the same transaction, so a workspace never has two. This and IMAP_SIGN_IN name their columns unqualified: they fit a
// query where only the mailbox table has a provider or an IMAP secret column (the read-consent join included).
export const OWN_MAILBOX = "provider IN ('smtp', 'outlook')"
// A Microsoft mailbox signs in to its incoming server with the refresh token kept for sending, so it has no IMAP secret of
// its own: its incoming server alone says reading is set up.
export const IMAP_SIGN_IN = "(imap_password_encrypted IS NOT NULL OR provider = 'outlook')"

export async function saveSmtpMailbox(db: Db, workspaceId: string, mailbox: Mailbox, master?: Buffer): Promise<string> {
  const id = randomUUID()
  const now = new Date().toISOString()
  const ciphertext = encryptSecret(mailbox.password, context(workspaceId, id), master)
  const stored = mailbox.imap === undefined ? await savedIncoming(db, workspaceId, mailbox.username) : null
  const imap = mailbox.imap ?? (stored ? { host: stored.host, port: stored.port } : null)
  const imapCiphertext = imap ? encryptSecret(mailbox.password, imapCredentialContext(workspaceId, id), master) : null
  // A save is a new connection (a new id): the incoming-mail settings are replaced with it and the last state is cleared.
  // The read position stays when it is still the same mailbox (address and incoming server), so mail that arrived while
  // the sign-in was broken is read next; another mailbox starts its own.
  await upsertOwnMailbox(db, workspaceId, 'smtp', [id, workspaceId, mailbox.host, mailbox.port, mailbox.username, ciphertext,
    imap?.host ?? null, imap?.port ?? null, imap ? mailbox.username : null, imapCiphertext, now, now])
  return id
}

const STATUS_FIELDS = 'id, smtp_host AS host, smtp_port AS port, smtp_username AS username'
const SMTP_ROW = `FROM mailbox_connections WHERE tenant_id = ? AND ${OWN_MAILBOX}`

// One transaction: the other kind of own mailbox goes, and this one replaces any of its own kind. Serializable, so on
// Postgres an app-password save and a Microsoft sign-in finishing at once cannot both commit and leave two mailboxes:
// one fails and the person saves again.
function upsertOwnMailbox(db: Db, workspaceId: string, provider: 'smtp' | 'outlook', values: (string | number | null)[]) {
  const same = 'lower(mailbox_connections.imap_username) = lower(excluded.imap_username) AND lower(mailbox_connections.imap_host) = lower(excluded.imap_host)'
  const keep = (column: string) => `${column} = CASE WHEN ${same} THEN mailbox_connections.${column} ELSE NULL END`
  return db.tx(function* (t) {
    yield* t.run(`DELETE FROM mailbox_connections WHERE tenant_id = ? AND ${OWN_MAILBOX} AND provider <> ?`, [workspaceId, provider])
    yield* t.run(`
      INSERT INTO mailbox_connections (id, tenant_id, provider, smtp_host, smtp_port, smtp_username,
        smtp_password_encrypted, imap_host, imap_port, imap_username, imap_password_encrypted, created_at, updated_at)
      VALUES (?, ?, '${provider}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, provider) DO UPDATE SET id = excluded.id, smtp_host = excluded.smtp_host,
        smtp_port = excluded.smtp_port, smtp_username = excluded.smtp_username,
        smtp_password_encrypted = excluded.smtp_password_encrypted, imap_host = excluded.imap_host,
        imap_port = excluded.imap_port, imap_username = excluded.imap_username,
        imap_password_encrypted = excluded.imap_password_encrypted, ${keep('imap_uidvalidity')}, ${keep('imap_last_uid')}, ${keep('imap_read_at')},
        imap_state = NULL, imap_state_at = NULL, created_at = excluded.created_at, updated_at = excluded.updated_at
    `, values)
  }, 'serializable')
}

// A mailbox the person signed in to with Microsoft (Refs #2402), after dazl signed in to its outgoing server (and, when
// `imap` is given, its incoming server) with the token that sign-in returned. Microsoft's refresh token is the only
// secret kept. As with an app password, the read position stays when it is the same address and incoming server.
export async function saveMicrosoftMailbox(db: Db, workspaceId: string, mailbox: { email: string; smtp: { host: string; port: number }; imap: { host: string; port: number } | null; refreshToken: string }, master?: Buffer): Promise<string> {
  const id = randomUUID()
  const now = new Date().toISOString()
  const sealed = encryptSecret(mailbox.refreshToken, microsoftCredentialContext(workspaceId, id), master)
  await upsertOwnMailbox(db, workspaceId, 'outlook', [id, workspaceId, mailbox.smtp.host, mailbox.smtp.port, mailbox.email, sealed,
    mailbox.imap?.host ?? null, mailbox.imap?.port ?? null, mailbox.imap ? mailbox.email : null, null, now, now])
  return id
}

// How the workspace's own mailbox signs in, or null when none is connected. Never the secret itself.
export async function ownMailboxSignIn(db: Db, workspaceId: string): Promise<'app_password' | 'microsoft' | null> {
  if (!(await tableExists(db, 'mailbox_connections'))) return null
  const row = await db.get<{ provider: string }>(`SELECT provider ${SMTP_ROW}`, [workspaceId])
  return row ? row.provider === 'outlook' ? 'microsoft' : 'app_password' : null
}

export async function smtpMailboxStatus(db: Db, workspaceId: string): Promise<MailboxStatus | null> {
  return await db.get<MailboxStatus>(`SELECT ${STATUS_FIELDS} ${SMTP_ROW}`, [workspaceId]) ?? null
}

// Whether the workspace sends from its own mailbox over SMTP, read or not. False when the store has no mailbox table yet.
export async function ownMailboxConnected(db: Db, workspaceId: string): Promise<boolean> {
  return (await tableExists(db, 'mailbox_connections')) && !!(await smtpMailboxStatus(db, workspaceId))
}

// What Settings shows about reading replies from this mailbox: the incoming server, how the last attempt went and when
// mail was last read in full. Null when the connection only sends. Never the sign-in.
export type ImapMailboxStatus = { host: string; port: number; state: string | null; state_at: number | null; read_at: number | null }
export async function imapMailboxStatus(db: Db, workspaceId: string): Promise<ImapMailboxStatus | null> {
  const row = await db.get<{ host: string | null; port: number | null; state: string | null; state_at: number | null; read_at: number | null }>(
    `SELECT imap_host AS host, imap_port AS port, imap_state AS state, imap_state_at AS state_at, imap_read_at AS read_at ${SMTP_ROW}`, [workspaceId])
  if (!row?.host) return null
  const n = (v: number | null) => v === null ? null : Number(v)
  return { host: row.host, port: Number(row.port), state: row.state, state_at: n(row.state_at), read_at: n(row.read_at) }
}

// The incoming server saved for this address, or null. It is never kept for another address: the new sign-in must not be
// sent to the old address's provider.
// The address an incoming server was saved for, when the server typed with another address is that one (review of #2409):
// the settings form shows the saved server, so leaving it as it is while connecting another mailbox would sign in there
// with the new mailbox's app password. Null when it is the same address, another server, or none is saved.
export async function carriedIncoming(db: Db, workspaceId: string, username: string, typedHost: string): Promise<string | null> {
  const address = await imapReadingAddress(db, workspaceId)
  if (!address || address.trim().toLowerCase() === username.trim().toLowerCase()) return null
  const saved = await imapMailboxStatus(db, workspaceId)
  return saved && saved.host.trim().toLowerCase() === typedHost.trim().toLowerCase() ? address : null
}

export async function savedIncoming(db: Db, workspaceId: string, username: string): Promise<{ host: string; port: number } | null> {
  // a Microsoft mailbox's incoming server takes no app password, so an app-password save never inherits it (Refs #2402)
  if (await ownMailboxSignIn(db, workspaceId) !== 'app_password') return null
  const address = await imapReadingAddress(db, workspaceId)
  if (!address || address.trim().toLowerCase() !== username.trim().toLowerCase()) return null
  const saved = await imapMailboxStatus(db, workspaceId)
  return saved && { host: saved.host, port: saved.port }
}

// The address replies are read from over IMAP, or null when the mailbox was saved without an incoming server (or the
// store has no mailbox table yet). Whether reading is ON also needs the read consent: lib/outreach/reply-reading.ts.
export async function imapReadingAddress(db: Db, workspaceId: string): Promise<string | null> {
  if (!(await tableExists(db, 'mailbox_connections'))) return null
  const row = await db.get<{ email: string | null }>(
    `SELECT imap_username AS email ${SMTP_ROW} AND imap_host IS NOT NULL AND ${IMAP_SIGN_IN}`, [workspaceId])
  return row?.email ?? null
}

// Stops reading from this mailbox without touching sending: the incoming server, its sealed sign-in, the read position
// and the state are cleared on exactly this connection. A replaced connection, or one with no incoming server, is false.
export async function removeImapSettings(db: Db, workspaceId: string, id: string): Promise<boolean> {
  return (await db.run(`UPDATE mailbox_connections SET imap_host = NULL, imap_port = NULL, imap_username = NULL, imap_password_encrypted = NULL,
    imap_uidvalidity = NULL, imap_last_uid = NULL, imap_state = NULL, imap_state_at = NULL, imap_read_at = NULL, updated_at = ?
    WHERE tenant_id = ? AND ${OWN_MAILBOX} AND id = ? AND imap_host IS NOT NULL`, [new Date().toISOString(), workspaceId, id])).changes === 1
}

export async function loadSmtpMailbox(db: Db, workspaceId: string, id: string, master?: Buffer): Promise<Mailbox | null> {
  const row = await db.get<MailboxStatus & { ciphertext: string }>(
    `SELECT ${STATUS_FIELDS}, smtp_password_encrypted AS ciphertext FROM mailbox_connections WHERE tenant_id = ? AND provider = 'smtp' AND id = ?`, [workspaceId, id],
  )
  if (!row) return null
  return { host: row.host, port: row.port, username: row.username, password: decryptSecret(row.ciphertext, context(workspaceId, id), master) }
}

export async function disconnectSmtpMailbox(db: Db, workspaceId: string, id: string): Promise<boolean> {
  return (await db.run(`DELETE ${SMTP_ROW} AND id = ?`, [workspaceId, id])).changes === 1
}
