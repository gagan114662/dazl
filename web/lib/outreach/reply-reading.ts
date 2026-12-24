// Whether reply reading is on for a workspace, on the Db layer (SQLite or Postgres): the current read consent, and a
// mailbox dazl can read. That is a connected Gmail account that granted read access and is still active (the same
// three checks as the reply sync, lib/outreach/replies.ts), or, Refs #2122, the workspace's own mailbox saved with its
// incoming server (read over IMAP, lib/email/imap-monitor.ts).
// Server only (reads the store); callers that cannot read it fail closed through their own error path.
import type { Db } from '../db/client.ts'
import { READ_CONSENT_VERSION } from './read-consent.ts'
import { readGmailStatus } from '../gmail/oauth.ts'
import { imapMailboxStatus, imapReadingAddress, ownMailboxSignIn, type ImapMailboxStatus } from '../email/smtp-store.ts'
import { norm, UNREADABLE_MESSAGE_HOLD_S } from './store.ts'
import { unreadSend } from './sent-from.ts'
import { imapProblemLine, imapUnreadableLine } from '../email/imap-state-copy.ts'

export async function hasReadConsentDb(db: Db, tenantId: string): Promise<boolean> {
  const consent = await db.get<{ version: string }>('SELECT version FROM mail_read_consent WHERE tenant_id = ?', [tenantId])
  return consent?.version === READ_CONSENT_VERSION
}

// Whether the connected Gmail account itself is read. What Settings says about Gmail uses this one.
export async function gmailReadingOn(db: Db, tenantId: string): Promise<boolean> {
  if (!(await hasReadConsentDb(db, tenantId))) return false
  const g = await readGmailStatus(db, tenantId)
  return !!g && g.read_granted && g.status === 'active'
}

export async function replyReadingOn(db: Db, tenantId: string): Promise<boolean> {
  if (await gmailReadingOn(db, tenantId)) return true
  return (await hasReadConsentDb(db, tenantId)) && !!(await imapReadingAddress(db, tenantId))
}

// Whether a missing reply means "no reply" for the emails sent since a time, so a result may show 0. Each mailbox sees
// only the replies to what it sent: every mailbox dazl sent from in that time has to be one it reads, and an own mailbox
// that was never read in full, or whose last read failed, does not count. Otherwise the count is unknown. Emails sent by hand are counted apart.
export async function repliesObserved(db: Db, tenantId: string, since = 0): Promise<boolean> {
  const gmail = await gmailReadingOn(db, tenantId) ? (await readGmailStatus(db, tenantId))?.email ?? null : null
  const own = await ownMailbox(db, tenantId)
  const imap = own && own.state.read_at !== null && own.reading === 'on' ? own.address : null
  if (!gmail && !imap) return false
  const unread = unreadSend({ gmail: gmail && norm(gmail), imap: imap && norm(imap) })
  return !(await db.get(`SELECT 1 AS n FROM outreach_messages WHERE tenant_id = ? AND status = 'sent' AND COALESCE(test, 0) = 0 AND sent_at >= ?
    AND ${unread.sql} LIMIT 1`, [tenantId, since, ...unread.params]))
}

// The workspace's own mailbox as it is read now: the address, the last read, and whether that went well. Null without the
// read consent or without an incoming server.
async function ownMailbox(db: Db, tenantId: string): Promise<{ address: string; state: ImapMailboxStatus; reading: 'on' | 'failing' } | null> {
  if (!(await hasReadConsentDb(db, tenantId))) return null
  const address = await imapReadingAddress(db, tenantId)
  const state = address ? await imapMailboxStatus(db, tenantId) : null
  return address && state ? { address, state, reading: state.state === null || state.state === 'ok' ? 'on' : 'failing' } : null
}

export async function freshOwnReplyAddress(db: Db, tenantId: string, since: number): Promise<string | null> {
  const own = await ownMailbox(db, tenantId)
  return own?.reading === 'on' && own.state.read_at !== null && own.state.read_at >= since ? norm(own.address) : null
}

// What the Outreach page says about it.
export async function ownMailboxReading(db: Db, tenantId: string): Promise<'on' | 'failing' | 'off'> {
  return (await ownMailbox(db, tenantId))?.reading ?? 'off'
}

// What the Inbox says about reading: whether the consent stands, whether a mailbox can be read at all, and the address
// replies are read as. Without an IMAP mailbox this is exactly Gmail's state, as before.
// reading_problem: one sentence when the last read of the workspace's own mailbox failed (what happened, what is on hold,
// what to do), else null. Only while reading is on: with the consent off nothing is read, so nothing is failing.
// reading_notice: one sentence when mail in that mailbox was passed over in the last week because it was too large to
// read (lib/email/imap-monitor.ts notes each one), else null.
export interface ReadingState { consent_accepted: boolean; read_granted: boolean; account: string | null; reading_problem: string | null; reading_notice: string | null }
export async function readingState(db: Db, tenantId: string, now = Math.floor(Date.now() / 1000)): Promise<ReadingState> {
  const [gmail, consent] = await Promise.all([readGmailStatus(db, tenantId), hasReadConsentDb(db, tenantId)])
  const gmailReads = !!gmail && gmail.read_granted && gmail.status === 'active'
  // Both are read when both are connected (syncMailboxReplies): an IMAP failure holds sends even while Gmail reads, so its
  // problem and notice are told either way. Gmail stays the account shown when it reads (review of #2409).
  const imap = await imapReadingAddress(db, tenantId)
  const state = consent && imap ? (await imapMailboxStatus(db, tenantId))?.state : null
  const skipped = consent && imap
    ? await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM autopilot_audit WHERE tenant_id = ? AND action = 'imap_message_unreadable' AND created_at > ?", [tenantId, now - UNREADABLE_MESSAGE_HOLD_S]).catch(() => undefined)
    : undefined
  return {
    consent_accepted: consent, read_granted: (gmail?.read_granted ?? false) || !!imap, account: gmailReads ? gmail.email : imap ?? (gmail?.status === 'active' ? gmail.email : null),
    reading_problem: imapProblemLine(state, state ? await ownMailboxSignIn(db, tenantId) : null), reading_notice: imapUnreadableLine(Number(skipped?.n ?? 0)),
  }
}
