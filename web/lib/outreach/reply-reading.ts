// Whether reply reading is on for a workspace, on the Db layer (SQLite or Postgres): the current read consent, and a
// mailbox dazl can read. That is a connected Gmail account that granted read access and is still active (the same
// three checks as the reply sync, lib/outreach/replies.ts), or, Refs #2122, the workspace's own mailbox saved with its
// incoming server (read over IMAP, lib/email/imap-monitor.ts).
// Server only (reads the store); callers that cannot read it fail closed through their own error path.
import type { Db } from '../db/client.ts'
import { READ_CONSENT_VERSION } from './read-consent.ts'
import { readGmailStatus } from '../gmail/oauth.ts'
import { imapMailboxStatus, imapReadingAddress } from '../email/smtp-store.ts'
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
  const gmail = await gmailReadingOn(db, tenantId)
  const state = (await hasReadConsentDb(db, tenantId)) && await imapReadingAddress(db, tenantId) ? await imapMailboxStatus(db, tenantId) : null
  const own = !!state && state.read_at !== null && (state.state === null || state.state === 'ok')
  if (gmail && own) return true
  if (!gmail && !own) return false
  return !(await db.get(`SELECT 1 AS n FROM outreach_messages WHERE tenant_id = ? AND status = 'sent' AND COALESCE(test, 0) = 0 AND sent_at >= ?
    AND sent_manually_at IS NULL AND ${gmail ? 'gmail_id IS NULL AND smtp_message_id IS NOT NULL' : 'gmail_id IS NOT NULL'} LIMIT 1`, [tenantId, since]))
}

// What the Inbox says about reading: whether the consent stands, whether a mailbox can be read at all, and the address
// replies are read as. Without an IMAP mailbox this is exactly Gmail's state, as before.
// reading_problem: one sentence when the last read of the workspace's own mailbox failed (what happened, what is on hold,
// what to do), else null. Only while reading is on: with the consent off nothing is read, so nothing is failing.
// reading_notice: one sentence when mail in that mailbox was passed over in the last week because it was too large to
// read (lib/email/imap-monitor.ts notes each one), else null.
export interface ReadingState { consent_accepted: boolean; read_granted: boolean; account: string | null; reading_problem: string | null; reading_notice: string | null }
const NOTICE_WINDOW_S = 7 * 86400
export async function readingState(db: Db, tenantId: string, now = Math.floor(Date.now() / 1000)): Promise<ReadingState> {
  const [gmail, consent] = await Promise.all([readGmailStatus(db, tenantId), hasReadConsentDb(db, tenantId)])
  const gmailReads = !!gmail && gmail.read_granted && gmail.status === 'active'
  const imap = gmailReads ? null : await imapReadingAddress(db, tenantId)
  const state = consent && imap ? (await imapMailboxStatus(db, tenantId))?.state : null
  const skipped = consent && imap
    ? await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM autopilot_audit WHERE tenant_id = ? AND action = 'imap_message_unreadable' AND created_at > ?", [tenantId, now - NOTICE_WINDOW_S]).catch(() => undefined)
    : undefined
  return {
    consent_accepted: consent, read_granted: (gmail?.read_granted ?? false) || !!imap, account: imap ?? (gmail?.status === 'active' ? gmail.email : null),
    reading_problem: imapProblemLine(state), reading_notice: imapUnreadableLine(Number(skipped?.n ?? 0)),
  }
}
