import type Database from 'better-sqlite3'
import { gmailStatus } from '../gmail/oauth.ts'
import { EMAIL_RE } from '../gmail/mime.ts'
import { smtpCredentialContext } from '../email/smtp-store.ts'
import { decryptSecret, getMasterKey } from '../secrets.ts'
import { tableExists } from './send-budget.ts'

// The mailbox an approved email goes out from (Refs #2122). Read synchronously from the raw store, so the send path can
// re-read it as its last check before the handoff, after every await.
//
// - Gmail, when its connection is active: every tenant that sends through Gmail today keeps doing so, unchanged.
// - Otherwise the tenant's own mailbox over SMTP (app password), when one is saved. A mailbox is saved only after dazl
//   signed in to it over TLS (lib/email/smtp-connect.ts verifySmtpMailbox), and its address is the sign-in address.
// - Otherwise a Gmail connection that needs reconnecting (the send path says so), or nothing: no mailbox is connected and
//   the email can only be copied out by hand.
export type SendingMailbox =
  | { kind: 'gmail'; email: string; status: string }
  | { kind: 'smtp'; email: string; connectionId: string }

type SmtpRow = { id: string; host: string; port: number; username: string }

export function smtpMailboxRow(db: Database.Database, tenantId: string): SmtpRow | null {
  if (!tableExists(db, 'mailbox_connections')) return null
  const row = db.prepare("SELECT id, smtp_host AS host, smtp_port AS port, smtp_username AS username FROM mailbox_connections WHERE tenant_id = ? AND provider = 'smtp'").get(tenantId) as SmtpRow | undefined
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

// What the Outreach page says it sends from: the mailbox a Send would use right now, or null when none can send (no
// mailbox, or only a Gmail connection that needs reconnecting). Never the sign-in or any credential, only the address.
export function readyMailbox(db: Database.Database, tenantId: string): { kind: SendingMailbox['kind']; email: string } | null {
  const m = sendingMailbox(db, tenantId)
  return m && (m.kind === 'smtp' || m.status === 'active') ? { kind: m.kind, email: m.email } : null
}

// The SMTP sign-in for exactly this connection, decrypted for one send. A replaced or disconnected mailbox reads null.
export function smtpCredentials(db: Database.Database, tenantId: string, connectionId: string, master = getMasterKey()): { host: string; port: number; username: string; password: string } | null {
  if (!tableExists(db, 'mailbox_connections')) return null
  const row = db.prepare("SELECT smtp_host AS host, smtp_port AS port, smtp_username AS username, smtp_password_encrypted AS ciphertext FROM mailbox_connections WHERE tenant_id = ? AND provider = 'smtp' AND id = ?").get(tenantId, connectionId) as { host: string; port: number; username: string; ciphertext: string } | undefined
  if (!row?.ciphertext) return null
  return { host: row.host, port: Number(row.port), username: row.username, password: decryptSecret(row.ciphertext, smtpCredentialContext(tenantId, connectionId), master) }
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
