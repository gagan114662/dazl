// Reading replies and delivery notices from a mailbox connected with an app password (Refs #2122). The scheduled tick and
// the manual "check now" call syncMailboxReplies: Gmail reply reading is unchanged for a workspace that reads through
// Gmail, and a workspace that saved its mailbox's incoming server is read here, behind the same read consent.
//
// What one pass does:
//   - signs in over verified TLS (lib/email/imap-client.ts) with the sign-in from the encrypted store, opens INBOX
//     read-only, and asks for the UIDs above the stored position (UIDVALIDITY + last UID);
//   - fetches only the correlation headers of at most `maxScan` of them, oldest first, and downloads a message (its first
//     `bodyBytes` bytes, never marking it read) only when those headers name a dazl Message-ID on the mailbox's domain or
//     it is a mailer-daemon/postmaster notice: at most `maxBodies` a pass. Other mail is never downloaded or recorded;
//   - hands each downloaded message to the inbound handling Gmail replies use (lib/outreach/replies.ts recordImapMessage):
//     matched by Message-ID only, then the same classification, opt-out, bounce and "a reply stops the sequence" code;
//   - moves the stored position past what was handled. A message whose handling failed, and everything after it, is read
//     again on the next pass; a message already recorded is never recorded twice (its key is its own Message-ID).
//
// A changed UIDVALIDITY (the provider renumbered the mailbox) means the stored UID no longer names anything: the pass
// starts a new position under the new value and re-reads mail from a bounded number of days back. Replies recorded before
// are recognised by their keys and change nothing. The first pass of a new connection reads the same bounded window.
//
// Every wait on the server is followed by a re-check that the read consent still stands and that the mailbox is still
// this connection, before anything is stored. A failure is written on the connection as a fixed reason (shown in
// Settings) and reported to the tick as a failed reply check; the server's own words and the sign-in are never kept.
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { imapCredentials, imapReadAuthorityLost, imapReadingMailbox, recordImapRead, type ImapState } from '../outreach/mailbox.ts'
import { imapCandidate, recordImapMessage, syncReplies, type SyncDeps, type SyncResult } from '../outreach/replies.ts'
import { auditAt } from '../outreach/autopilot.ts'
import { ImapError, openImap, type ImapDeps, type ImapLimits, type ImapSession } from './imap-client.ts'
import { headerBlock, mimeTree } from './mime-tree.ts'

export interface ImapReadLimits { maxScan: number; maxBodies: number; bodyBytes: number; windowDays: number }
export const IMAP_READ_LIMITS: ImapReadLimits = { maxScan: 200, maxBodies: 25, bodyBytes: 256 * 1024, windowDays: 7 }

export interface ImapSyncDeps extends ImapDeps {
  now?: number
  master?: Buffer
  resolveMxFor?: (domain: string) => Promise<string[]>
  /** read limits (above) and the connection's time and byte limits (imap-client.ts), both overridable */
  limits?: Partial<ImapReadLimits & ImapLimits>
}

// A mailbox read over IMAP belongs to a provider dazl cannot name, so no receiving server's authentication line is
// believed: a permanent failure is always a review item here (replies.ts recordDeliveryNotice).
const NO_TRUSTED_SERVERS: string[] = []
const noMx = async (): Promise<string[]> => []

// The message's own key: its Message-ID when it has one, otherwise its bytes. Never its UID, which a provider may reassign.
function messageKey(raw: Buffer, messageId: string | undefined): string {
  const id = messageId?.trim()
  return `imap:${createHash('sha256').update(id ? `id:${id}` : raw).digest('hex').slice(0, 40)}`
}

const FAILED: Record<string, { state: ImapState; error: string }> = {
  sign_in: { state: 'sign_in', error: 'imap_sign_in_failed' },
  unreachable: { state: 'unreachable', error: 'imap_unavailable' },
  timeout: { state: 'timeout', error: 'imap_unavailable' },
  protocol: { state: 'protocol', error: 'imap_unavailable' },
}

export async function syncImapReplies(db: Database.Database, tenantId: string, d: ImapSyncDeps = {}): Promise<SyncResult> {
  const out: SyncResult = { threads: 0, replies: 0, optOuts: 0, bounces: 0, consents: 0, reviews: 0 }
  const now = d.now ?? Math.floor(Date.now() / 1000)
  const limits = { ...IMAP_READ_LIMITS, ...d.limits }
  const box = imapReadingMailbox(db, tenantId)
  if (!box) return { ...out, error: 'reading_not_enabled' }
  const lost = () => imapReadAuthorityLost(db, tenantId, box.id)
  const notEnabled = (): SyncResult => ({ ...out, error: 'reading_not_enabled' })
  // The failure is written on the connection (if it is still this one) and in the audit trail, as a fixed reason only.
  const fail = (state: ImapState, error: string, cursor?: { uidValidity: number; lastUid: number }): SyncResult => {
    recordImapRead(db, tenantId, box.id, { state, now, cursor })
    auditAt(db, tenantId, 'sync_error', `incoming mail: ${state}`, undefined, undefined, now)
    return { ...out, error }
  }

  let creds: ReturnType<typeof imapCredentials>
  try { creds = imapCredentials(db, tenantId, box.id, d.master) } catch { return fail('failed', 'reply_sync_failed') } // the stored sign-in cannot be opened
  if (!creds) return notEnabled()

  const senderDomain = box.email.split('@')[1] ?? ''
  let session: ImapSession | undefined
  // The position to store: every UID up to it was handled (or is not ours to read). A pass that did not finish stores
  // nothing until it is above 0 (the next one starts from the bounded window again, never from the first message); a
  // finished pass stores it even at 0, an empty mailbox, so a renumbered empty mailbox is noted once and not every pass.
  const done = { uidValidity: 0, lastUid: 0 }
  const cursor = (finished = false) => done.lastUid > 0 || (finished && done.uidValidity > 0) ? { ...done } : undefined
  try {
    session = await openImap(creds, { lookup: d.lookup, dial: d.dial, limits: d.limits })
    if (lost()) return notEnabled()
    const inbox = await session.examineInbox()
    if (lost()) return notEnabled()
    done.uidValidity = inbox.uidValidity
    const resumed = box.uidValidity === inbox.uidValidity && box.lastUid !== null
    const reset = box.uidValidity !== null && box.uidValidity !== inbox.uidValidity
    const base = resumed ? box.lastUid! : 0
    // A new position (first read, or the mailbox was renumbered) starts from a bounded window, not from the mailbox's
    // first message. SINCE compares whole days, so the window opens a day early.
    const uids = resumed ? await session.searchUids({ afterUid: base }) : await session.searchUids({ since: now - (limits.windowDays + 1) * 86400 })
    if (lost()) return notEnabled()
    if (reset) auditAt(db, tenantId, 'imap_mailbox_reset', 'the mailbox was renumbered by its provider; recent mail is read again', undefined, undefined, now)

    const scan = uids.slice(0, limits.maxScan)
    const heads = scan.length ? await session.fetchHeaders(scan) : []
    if (lost()) return notEnabled()
    const candidates = heads.filter(h => imapCandidate(headerBlock(h.headers), senderDomain)).map(h => h.uid)
    const take = candidates.slice(0, limits.maxBodies)
    const bodies = take.length ? await session.fetchBodies(take, limits.bodyBytes) : []
    if (lost()) return notEnabled()

    // The last scanned UID below a given one: everything up to it is handled once the candidates before it are.
    const before = (uid: number) => { let p = base; for (const u of scan) { if (u < uid) p = u; else break } return p }
    const position = (lastUid: number) => { done.lastUid = Math.max(done.lastUid, lastUid) }
    const byUid = new Map(bodies.map(b => [b.uid, b] as const))
    for (const uid of take) {
      position(before(uid))
      const message = byUid.get(uid)
      if (!message) throw new ImapError('protocol') // asked for and not returned: read again next pass, never skipped
      const payload = mimeTree(message.raw)
      const key = messageKey(message.raw, payload.headers?.find(h => h.name.toLowerCase() === 'message-id')?.value)
      let kept: boolean
      try {
        kept = await recordImapMessage(db, tenantId, { id: key, at: message.internalDate, payload }, {
          senderDomain, now, mailboxEmail: box.email, trustedAuthservIds: NO_TRUSTED_SERVERS, resolveMxFor: d.resolveMxFor ?? noMx, authorityLost: lost,
        }, out)
      } catch {
        // The store refused this message: the position stays before it, and the pass is a failed reply check.
        return fail('failed', 'reply_sync_failed', cursor())
      }
      if (!kept || lost()) return notEnabled()
      out.threads++
    }
    // What this pass left for the next: the first candidate it did not download and everything scanned after it, plus
    // every UID it did not scan.
    const unread = candidates[take.length]
    const remaining = uids.length - scan.length + (unread === undefined ? 0 : scan.filter(u => u >= unread).length)
    if (unread !== undefined) position(before(unread))
    else if (scan.length < uids.length) position(scan[scan.length - 1])
    // Nothing left: the position is the end of the mailbox as it was opened (a new position skips mail older than the window).
    else position(Math.max(base, scan.length ? scan[scan.length - 1] : 0, inbox.uidNext - 1))
    if (remaining > 0) {
      out.remaining = remaining
      // read only as far as the stored position, not as of now
      const at = heads.find(h => h.uid === done.lastUid)?.internalDate
      out.freshAsOf = Math.min(now, at ?? box.readAt ?? now - limits.windowDays * 86400)
    }
    if (lost()) return notEnabled()
    recordImapRead(db, tenantId, box.id, { state: 'ok', now, cursor: cursor(true), complete: remaining === 0 })
    return out
  } catch (e) {
    const known = e instanceof ImapError ? FAILED[e.failure] : undefined
    if (lost()) return notEnabled()
    return known ? fail(known.state, known.error, cursor()) : fail('failed', 'reply_sync_failed', cursor())
  } finally {
    await session?.logout()
  }
}

// The one entry for reading replies, whatever the mailbox: Gmail's reply sync exactly as before for a workspace with no
// incoming-mail settings; the IMAP read for one that has them; both when a workspace has an active read-granted Gmail
// connection as well (each reads only the sends that went out through it, so nothing is counted twice).
export interface MailboxSyncDeps extends ImapSyncDeps { gmail?: SyncDeps }
export async function syncMailboxReplies(db: Database.Database, tenantId: string, d: MailboxSyncDeps = {}): Promise<SyncResult> {
  if (!imapReadingMailbox(db, tenantId)) return syncReplies(db, tenantId, d.gmail)
  const imap = await syncImapReplies(db, tenantId, d)
  const gmail = await syncReplies(db, tenantId, d.gmail)
  if (gmail.error === 'reading_not_enabled') return imap // no Gmail reading for this workspace: the IMAP read is the result
  const merged: SyncResult = {
    threads: gmail.threads + imap.threads, replies: gmail.replies + imap.replies, optOuts: gmail.optOuts + imap.optOuts,
    bounces: gmail.bounces + imap.bounces, consents: gmail.consents + imap.consents, reviews: gmail.reviews + imap.reviews,
  }
  const remaining = (gmail.remaining ?? 0) + (imap.remaining ?? 0)
  if (remaining) merged.remaining = remaining
  if (gmail.neverRead) merged.neverRead = gmail.neverRead
  const fresh = [gmail.freshAsOf, imap.freshAsOf].filter((v): v is number => typeof v === 'number')
  if (fresh.length) merged.freshAsOf = Math.min(...fresh)
  const error = gmail.error ?? imap.error
  if (error) merged.error = error
  return merged
}
