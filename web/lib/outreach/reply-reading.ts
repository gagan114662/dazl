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

export async function replyReadingOn(db: Db, tenantId: string): Promise<boolean> {
  if (!(await hasReadConsentDb(db, tenantId))) return false
  const g = await readGmailStatus(db, tenantId)
  if (!!g && g.read_granted && g.status === 'active') return true
  return !!(await imapReadingAddress(db, tenantId))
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
