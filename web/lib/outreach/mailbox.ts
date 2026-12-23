import type Database from 'better-sqlite3'
import { gmailStatus } from '../gmail/oauth.ts'
import { EMAIL_RE } from '../gmail/mime.ts'
import { IMAP_SIGN_IN, imapCredentialContext, OWN_MAILBOX, smtpCredentialContext } from '../email/smtp-store.ts'
import { microsoftAccessToken } from '../email/microsoft-sign-in.ts'
import type { MailboxAuth } from '../email/mailbox-auth.ts'
import { decryptSecret, getMasterKey } from '../secrets.ts'
import { columnExists, tableExists } from './send-budget.ts'
import { READ_CONSENT_VERSION } from './read-consent.ts'
import { mailboxesRead, norm, REPLY_SAFETY_STALE_S } from './store.ts'
import { auditAt } from './autopilot.ts'

// The mailbox an approved email goes out from (Refs #2122). Read synchronously from the raw store, so the send path can
// re-read it as its last check before the handoff, after every await.
//
// - Gmail, when its connection is active: every tenant that sends through Gmail today keeps doing so, unchanged.
// - Otherwise the tenant's own mailbox over SMTP, when one is saved: signed in to with an app password, or with Microsoft
//   sign-in (Refs #2402; lib/email/microsoft-sign-in.ts). A mailbox is saved only after dazl signed in to it over TLS
//   (lib/email/smtp-connect.ts verifySmtpMailbox), and its address is the sign-in address. Both are kind 'smtp': every
//   rule below holds for both, and only the sign-in (smtpCredentials, imapCredentials) differs.
// - Otherwise a Gmail connection that needs reconnecting (the send path says so), or nothing: no mailbox is connected and
//   the email can only be copied out by hand.
export type SendingMailbox =
  | { kind: 'gmail'; email: string; status: string }
  | { kind: 'smtp'; email: string; connectionId: string }

type SmtpRow = { id: string; host: string; port: number; username: string }

export function smtpMailboxRow(db: Database.Database, tenantId: string): SmtpRow | null {
  if (!tableExists(db, 'mailbox_connections')) return null
  const row = db.prepare(`SELECT id, smtp_host AS host, smtp_port AS port, smtp_username AS username FROM mailbox_connections WHERE tenant_id = ? AND ${OWN_MAILBOX}`).get(tenantId) as SmtpRow | undefined
  // Only a mailbox whose sign-in is an email address can be a sender: that address is the From line and the envelope.
  return row && EMAIL_RE.test(row.username) ? { ...row, port: Number(row.port) } : null
}

export function sendingMailbox(db: Database.Database, tenantId: string): SendingMailbox | null {
  const gmail = gmailStatus(db, tenantId)
  if (gmail?.status === 'active') return { kind: 'gmail', email: gmail.email, status: gmail.status }
  const smtp = smtpMailboxRow(db, tenantId)
  if (smtp) return { kind: 'smtp', email: smtp.username, connectionId: smtp.id }
  return gmail ? { kind: 'gmail', email: gmail.email, status: gmail.status } : null
}

// Whether the mailbox a Send would use now is itself the one whose replies are read, the way it sends: Google's reply check
// for a Google connection, the incoming server for an app-password mailbox. What a sequence needs to be approved or resumed.
export function sendingMailboxIsRead(db: Database.Database, tenantId: string): boolean {
  const via = sendingMailbox(db, tenantId)
  if (!via) return false
  const read = mailboxesRead(db, tenantId)
  return (via.kind === 'smtp' ? read.imap : read.gmail) === norm(via.email)
}

// Why a follow-up may not go out from the app-password mailbox that sent the first email, or null when it may
// (Refs #2122). Follow-ups leave with no click, so they need more than reading switched on: the last complete read of
// that mailbox has to be inside the window every send uses for stale replies.
// 'gmail_disconnected' is only ever shown for a set whose first email left through Gmail while the workspace now sends
// from an app-password mailbox; smtpFollowupWait never returns it.
export type FollowupWait = 'mailbox_disconnected' | 'sender_changed' | 'mailbox_reading_off' | 'mailbox_read_failed' | 'mailbox_reading_stale' | 'mailbox_message_unread' | 'gmail_disconnected'
// `rootSentAt` is when the set's first email left: given, a message the reader passed over unread since holds the set
// until the person says they checked their mailbox (see unreadMessageHold); a set not yet started has nothing to hold.
export function smtpFollowupWait(db: Database.Database, tenantId: string, sentFrom: string, now: number, rootSentAt?: number | null, setId?: string): FollowupWait | null {
  const via = sendingMailbox(db, tenantId)
  if (via?.kind !== 'smtp' || norm(via.email) !== norm(sentFrom)) return via && smtpMailboxRow(db, tenantId) ? 'sender_changed' : 'mailbox_disconnected'
  const box = imapReadingMailbox(db, tenantId)
  if (!box || norm(box.email) !== norm(via.email)) return 'mailbox_reading_off'
  if (!sendingMailboxIsRead(db, tenantId)) return 'mailbox_read_failed'
  if (box.readAt === null || now - box.readAt > REPLY_SAFETY_STALE_S) return 'mailbox_reading_stale'
  if (rootSentAt != null && setId !== undefined && unreadMessageHold(db, tenantId, via.email, rootSentAt, setId)) return 'mailbox_message_unread'
  return null
}

// A message the reader passed over unread may be a reply, an opt-out or a delivery failure, and the read position has
// moved on, so no later read rules it out. Every set that started in that mailbox before the pass waits until the person
// says they checked it: the notes and the confirmations are audit rows keyed by the mailbox address (message_id), so
// neither the notice's age nor another mailbox connected later changes the answer. A confirmation names the sets the page
// showed and how many notes it showed, one row per set, and covers exactly those: a note written after (counting avoids
// comparing timestamps that tie), a set the page did not show, or one that later enters the list stays held. A set that
// really got a reply, opt-out or failure notice is stopped by the person, which ends it; the confirmation says only that
// nothing else needs that.
const unreadKey = (email: string) => norm(email)
const checkedDetail = (count: number, setId: string) => `checked ${count} set ${setId}`
export function unreadNotes(db: Database.Database, tenantId: string, email: string): { count: number; newest: number | null } {
  if (!tableExists(db, 'autopilot_audit')) return { count: 0, newest: null }
  const skips = db.prepare("SELECT COUNT(*) AS n, MAX(created_at) AS at FROM autopilot_audit WHERE tenant_id = ? AND action = 'imap_message_unreadable' AND message_id = ?").get(tenantId, unreadKey(email)) as { n: number; at: number | null }
  return { count: Number(skips.n), newest: skips.at }
}
// The sequences page lists this many sets, newest first, ties broken by id (GET /api/outreach/sequences and this one
// share the order). A confirmation can only name sets in that list, the ones the person could see and stop.
export const SEQUENCES_LISTED = 200
// Only the app-password mailbox the workspace sends from now, and only its own passed-over notes, put open sets first. A
// workspace that sends through Gmail (Gmail wins while it is active, even with an app-password mailbox still saved), or
// whose old app-password mailbox was disconnected or replaced, keeps the plain newest-first list; the old notes stay on record. Email-done sets stay in the open group: their LinkedIn steps and replies
// to record are shown only inside that parent, as are drafts. The route and the confirmation validator share this order.
export function sequencesListOrder(db: Database.Database, tenantId: string): string {
  const box = imapReadingMailbox(db, tenantId)
  const via = sendingMailbox(db, tenantId)
  const passedOver = box !== null && via?.kind === 'smtp' && norm(via.email) === norm(box.email) && unreadNotes(db, tenantId, box.email).count > 0
  return passedOver ? "CASE WHEN status IN ('replied','stopped') THEN 1 ELSE 0 END, created_at DESC, id DESC" : 'created_at DESC, id DESC'
}
export const listedSequencesSql = (db: Database.Database, tenantId: string) => `SELECT id FROM sequences WHERE tenant_id = ? ORDER BY ${sequencesListOrder(db, tenantId)} LIMIT ${SEQUENCES_LISTED}`
// Notes only accumulate, so a confirmation of this set at exactly today's count is the one that covers every note.
export function unreadMessageHold(db: Database.Database, tenantId: string, email: string, rootSentAt: number, setId: string): boolean {
  const u = unreadNotes(db, tenantId, email)
  if (u.newest === null || rootSentAt > u.newest) return false
  return !db.prepare("SELECT 1 FROM autopilot_audit WHERE tenant_id = ? AND action = 'imap_unread_checked' AND message_id = ? AND detail = ? LIMIT 1").get(tenantId, unreadKey(email), checkedDetail(u.count, setId))
}
// 'stale' when the page showed another mailbox, another number of notes or a set outside the list: nothing is recorded.
export function markUnreadChecked(db: Database.Database, tenantId: string, seen: { mailbox: unknown; count: unknown; ids: unknown }, now = Math.floor(Date.now() / 1000)): 'ok' | 'stale' {
  const box = imapReadingMailbox(db, tenantId)
  if (!box || typeof seen.mailbox !== 'string' || norm(seen.mailbox) !== norm(box.email) || !Number.isInteger(seen.count)) return 'stale'
  if (!Array.isArray(seen.ids) || seen.ids.length > SEQUENCES_LISTED || !seen.ids.every((i: unknown) => typeof i === 'string')) return 'stale'
  if (unreadNotes(db, tenantId, box.email).count !== seen.count) return 'stale'
  const listed = new Set((db.prepare(listedSequencesSql(db, tenantId)).all(tenantId) as { id: string }[]).map(r => r.id))
  if (!seen.ids.every((i: string) => listed.has(i))) return 'stale'
  for (const id of seen.ids as string[]) auditAt(db, tenantId, 'imap_unread_checked', checkedDetail(seen.count, id), undefined, unreadKey(box.email), now)
  return 'ok'
}

// The address a set still waiting on follow-ups sent its first email from, when that email left an app-password mailbox.
export function smtpSetSender(db: Database.Database, tenantId: string): string | null {
  const row = db.prepare(`SELECT m.sent_from FROM sequences s JOIN outreach_messages m ON m.id = s.message_id AND m.tenant_id = s.tenant_id
    WHERE s.tenant_id = ? AND s.status IN ('approved','active') AND m.smtp_message_id IS NOT NULL AND m.sent_from IS NOT NULL LIMIT 1`).get(tenantId) as { sent_from: string } | undefined
  return row?.sent_from ?? null
}

// When the oldest email still on record went out from this address (unix seconds), or null: how far back a new read
// position has to start so that no answer to any of them is left unread.
export function oldestSendFrom(db: Database.Database, tenantId: string, email: string): number | null {
  const row = db.prepare("SELECT MIN(COALESCE(sent_at, claimed_at)) AS at FROM outreach_messages WHERE tenant_id = ? AND lower(sent_from) = ? AND status IN ('sent','sending','uncertain')").get(tenantId, norm(email)) as { at: number | null } | undefined
  return int(row?.at)
}

// What the Outreach page says it sends from: the mailbox a Send would use right now, or null when none can send (no
// mailbox, or only a Gmail connection that needs reconnecting). Never the sign-in or any credential, only the address.
export function readyMailbox(db: Database.Database, tenantId: string): { kind: SendingMailbox['kind']; email: string } | null {
  const m = sendingMailbox(db, tenantId)
  return m && (m.kind === 'smtp' || m.status === 'active') ? { kind: m.kind, email: m.email } : null
}

// The SMTP sign-in for exactly this connection, for one send. A replaced or disconnected mailbox reads null.
export function smtpCredentials(db: Database.Database, tenantId: string, connectionId: string, master = getMasterKey()): MailboxSignIn | null {
  if (!tableExists(db, 'mailbox_connections')) return null
  const row = db.prepare(`SELECT provider, smtp_host AS host, smtp_port AS port, smtp_username AS username, smtp_password_encrypted AS ciphertext FROM mailbox_connections WHERE tenant_id = ? AND ${OWN_MAILBOX} AND id = ?`).get(tenantId, connectionId) as { provider: string; host: string; port: number; username: string; ciphertext: string } | undefined
  if (!row?.ciphertext) return null
  return { host: row.host, port: Number(row.port), username: row.username, ...signInFor(db, tenantId, connectionId, row.provider, row.ciphertext, smtpCredentialContext(tenantId, connectionId), master) }
}

// The send path's sender check at the handoff, for a message prepared to go out over SMTP: the mailbox the tenant
// sends from now must still be this SMTP connection (same id, same address). Gmail becoming active meanwhile, a
// disconnect, or a reconnect (a new id, even at the same address) refuses the send.
export function smtpSenderStillCurrent(db: Database.Database, tenantId: string, expected: { email: string; connectionId: string }): 'gmail_not_connected' | 'sender_changed' | 'connection_replaced' | null {
  const now = sendingMailbox(db, tenantId)
  if (!now) return 'gmail_not_connected'
  if (now.kind !== 'smtp' || now.email.toLowerCase() !== expected.email.toLowerCase()) return 'sender_changed'
  if (now.connectionId !== expected.connectionId) return 'connection_replaced'
  return null
}

// ---------- reading replies over IMAP (Refs #2122) ----------
// A mailbox connected with an app password is read for replies and delivery notices only when both hold: the workspace's
// read consent stands at the current version (the same consent as Gmail reply reading), and the person saved the
// mailbox's incoming server with it. A store from before the read-position columns existed has nothing to read with.
export interface ImapReadingMailbox { id: string; host: string; port: number; email: string; uidValidity: number | null; lastUid: number | null; readAt: number | null }
const imapReady = (db: Database.Database) => tableExists(db, 'mail_read_consent') && columnExists(db, 'mailbox_connections', 'imap_last_uid')
const int = (v: unknown): number | null => v === null || v === undefined ? null : Number(v)

export function imapReadingMailbox(db: Database.Database, tenantId: string): ImapReadingMailbox | null {
  if (!imapReady(db)) return null
  const row = db.prepare(`SELECT m.id, m.imap_host AS host, m.imap_port AS port, m.imap_username AS email, m.imap_uidvalidity AS v, m.imap_last_uid AS uid, m.imap_read_at AS read_at
    FROM mailbox_connections m JOIN mail_read_consent c ON c.tenant_id = m.tenant_id
    WHERE m.tenant_id = ? AND ${OWN_MAILBOX} AND c.version = ? AND m.imap_host IS NOT NULL AND ${IMAP_SIGN_IN}`).get(tenantId, READ_CONSENT_VERSION) as { id: string; host: string; port: number; email: string | null; v: number | null; uid: number | null; read_at: number | null } | undefined
  if (!row || !row.email || !EMAIL_RE.test(row.email)) return null
  return { id: row.id, host: row.host, port: Number(row.port), email: row.email, uidValidity: int(row.v), lastUid: int(row.uid), readAt: int(row.read_at) }
}

// The workspaces the scheduled tick reads over IMAP: the same two conditions, for every workspace at once.
export function imapReadTenants(db: Database.Database): string[] {
  if (!imapReady(db)) return []
  return (db.prepare(`SELECT m.tenant_id FROM mailbox_connections m JOIN mail_read_consent c ON c.tenant_id = m.tenant_id
    WHERE ${OWN_MAILBOX} AND c.version = ? AND m.imap_host IS NOT NULL AND ${IMAP_SIGN_IN} ORDER BY m.tenant_id`).all(READ_CONSENT_VERSION) as { tenant_id: string }[]).map(r => r.tenant_id)
}

// Re-proved after every wait on the server, before anything read is stored: the consent still stands and the mailbox
// being read is still this connection (a reconnect, even to the same address, is a new one). An unreadable check is a loss.
export function imapReadAuthorityLost(db: Database.Database, tenantId: string, connectionId: string): boolean {
  try { return imapReadingMailbox(db, tenantId)?.id !== connectionId } catch { return true }
}

// The incoming-server sign-in for exactly this connection, for one read. A replaced or disconnected mailbox reads null.
// A Microsoft mailbox has no incoming-server secret of its own: it signs in with a token from the one refresh token.
export function imapCredentials(db: Database.Database, tenantId: string, connectionId: string, master = getMasterKey()): MailboxSignIn | null {
  if (!imapReady(db)) return null
  const row = db.prepare(`SELECT provider, imap_host AS host, imap_port AS port, imap_username AS username, imap_password_encrypted AS ciphertext FROM mailbox_connections WHERE tenant_id = ? AND ${OWN_MAILBOX} AND id = ?`).get(tenantId, connectionId) as { provider: string; host: string | null; port: number | null; username: string | null; ciphertext: string | null } | undefined
  if (!row || !row.host || !row.username || (row.provider !== 'outlook' && !row.ciphertext)) return null
  return { host: row.host, port: Number(row.port), username: row.username, ...signInFor(db, tenantId, connectionId, row.provider, row.ciphertext ?? '', imapCredentialContext(tenantId, connectionId), master) }
}

// How one use signs in to exactly this connection: its app password, decrypted for it, or for a Microsoft mailbox a fresh
// access token, fetched only when the connection is opened (lib/email/microsoft-sign-in.ts microsoftAccessToken).
export type MailboxSignIn = { host: string; port: number; username: string } & MailboxAuth
function signInFor(db: Database.Database, tenantId: string, connectionId: string, provider: string, ciphertext: string, context: string, master: Buffer): MailboxAuth {
  return provider === 'outlook' ? { accessToken: () => microsoftAccessToken(db, tenantId, connectionId, { master }) } : { password: decryptSecret(ciphertext, context, master) }
}

// What a read leaves on the connection. state: 'ok', or the fixed reason the attempt failed (shown in Settings in plain
// words). cursor: where the next read starts; it only ever moves forward inside one UIDVALIDITY. readAt: set when the
// attempt read everything it meant to. Bound to the connection id, so a read of a replaced mailbox writes nothing.
export type ImapState = 'ok' | 'sign_in' | 'unreachable' | 'timeout' | 'protocol' | 'failed'
// The read position alone, written as each message is handled so a pass that ends early keeps what it did. Forward
// only inside one UIDVALIDITY, and only on this connection.
// With an attempt number only the attempt that started last moves the position: an older read that opened the mailbox
// before the provider renumbered it must not put back the old numbering (review of #2409).
export function saveImapPosition(db: Database.Database, tenantId: string, connectionId: string, cursor: { uidValidity: number; lastUid: number }, attempt?: number | null): void {
  if (!imapReady(db)) return
  const newest = typeof attempt === 'number' ? ' AND imap_attempt = ?' : ''
  db.prepare(`UPDATE mailbox_connections SET imap_uidvalidity = ?, imap_last_uid = ?
    WHERE tenant_id = ? AND ${OWN_MAILBOX} AND id = ? AND (imap_uidvalidity IS NULL OR imap_uidvalidity <> ? OR imap_last_uid IS NULL OR imap_last_uid < ?)${newest}`).run(cursor.uidValidity, cursor.lastUid, tenantId, connectionId, cursor.uidValidity, cursor.lastUid, ...(newest ? [attempt] : []))
}
// A read attempt starts by taking the next number on its connection. Two reads can overlap (the scheduled one and a
// "check now") and can start in the same second: the state is written only by the attempt that started last, so an
// older one that finishes late never replaces what a newer one found (review of #2409). null: not this workspace's connection.
export function beginImapRead(db: Database.Database, tenantId: string, connectionId: string): number | null {
  if (!imapReady(db) || !columnExists(db, 'mailbox_connections', 'imap_attempt')) return null
  return db.transaction(() => {
    db.prepare(`UPDATE mailbox_connections SET imap_attempt = COALESCE(imap_attempt, 0) + 1 WHERE tenant_id = ? AND ${OWN_MAILBOX} AND id = ?`).run(tenantId, connectionId)
    const row = db.prepare(`SELECT imap_attempt AS n FROM mailbox_connections WHERE tenant_id = ? AND ${OWN_MAILBOX} AND id = ?`).get(tenantId, connectionId) as { n: number | null } | undefined
    return typeof row?.n === 'number' ? row.n : null
  }).immediate()
}
export function recordImapRead(db: Database.Database, tenantId: string, connectionId: string, r: { state: ImapState; now: number; cursor?: { uidValidity: number; lastUid: number }; complete?: boolean; attempt?: number | null }): boolean {
  if (!imapReady(db)) return false
  return db.transaction(() => {
    if (r.cursor) saveImapPosition(db, tenantId, connectionId, r.cursor, r.attempt)
    const set = 'UPDATE mailbox_connections SET imap_state = ?, imap_state_at = ?, imap_read_at = CASE WHEN ? = 1 THEN ? ELSE imap_read_at END'
    const values = [r.state, r.now, r.complete ? 1 : 0, r.now, tenantId, connectionId]
    // With an attempt number only the newest attempt writes; without one (no attempt column yet) a later start time wins.
    if (typeof r.attempt === 'number') return db.prepare(`${set} WHERE tenant_id = ? AND ${OWN_MAILBOX} AND id = ? AND imap_attempt = ?`).run(...values, r.attempt).changes === 1
    return db.prepare(`${set} WHERE tenant_id = ? AND ${OWN_MAILBOX} AND id = ? AND (imap_state_at IS NULL OR imap_state_at <= ?)`).run(...values, r.now).changes === 1
  }).immediate()
}
