// Reading replies and delivery notices from a mailbox connected with an app password (Refs #2122). The scheduled tick and
// the manual "check now" call syncMailboxReplies: Gmail reply reading is unchanged for a workspace that reads through
// Gmail, and a workspace that saved its mailbox's incoming server is read here, behind the same read consent.
//
// What one pass does:
//   - signs in over verified TLS (lib/email/imap-client.ts) with the sign-in from the encrypted store, opens INBOX
//     read-only, and asks for the UIDs above the stored position (UIDVALIDITY + last UID);
//   - fetches only the correlation headers of at most `maxScan` of them, oldest first and a few at a time, and downloads
//     a message (its first `bodyBytes` bytes, never marking it read) only when those headers name a dazl Message-ID on
//     the mailbox's domain or it is a mailer-daemon/postmaster notice: at most `maxBodies` a pass, one at a time. Other
//     mail is never downloaded or recorded;
//   - hands each downloaded message to the inbound handling Gmail replies use (lib/outreach/replies.ts recordImapMessage):
//     matched by Message-ID only, then the same classification, opt-out, bounce and "a reply stops the sequence" code;
//   - moves the stored position past each message as it is handled, and stops starting new work once the pass has used
//     its byte or time budget: the rest waits for the next pass. A message whose handling failed, and everything after
//     it, is read again on the next pass; a message already recorded is never recorded twice (its key is its own Message-ID).
//
// A changed UIDVALIDITY (the provider renumbered the mailbox) means the stored UID no longer names anything: the pass
// starts a new position under the new value and re-reads mail from a week back, or from the last complete read if that
// is longer ago. Replies recorded before
// are recognised by their keys and change nothing. The first pass of a new connection reads the same
// window, or from the oldest email sent from that address if that is longer ago.
//
// Every wait on the server is followed by a re-check that the read consent still stands and that the mailbox is still
// this connection, before anything is stored. A failure is written on the connection as a fixed reason (shown in
// Settings) and reported to the tick as a failed reply check; the server's own words and the sign-in are never kept.
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { beginImapRead, imapCredentials, imapReadAuthorityLost, imapReadingMailbox, oldestSendFrom, recordImapRead, saveImapPosition, type ImapState } from '../outreach/mailbox.ts'
import { imapCandidate, recordImapMessage, syncReplies, type SyncDeps, type SyncResult } from '../outreach/replies.ts'
import { auditAt } from '../outreach/autopilot.ts'
import { ImapError, openImap, type ImapDeps, type ImapHeader, type ImapLimits, type ImapMessage, type ImapSession } from './imap-client.ts'
import { headerBlock, mimeTree } from './mime-tree.ts'

// maxScan / maxBodies: messages looked at / downloaded in one pass. headerBatch: header lines are asked for this many
// messages at a time (the first step of a pass is one message), headerBytes of them each; a message is downloaded on its
// own, its first bodyBytes. passBytes / passMs: once the pass has received or taken this much it starts nothing new and
// leaves the rest for the next pass. Both sit inside the connection's own hard limits (imap-client.ts IMAP_LIMITS), with
// room for the largest single step, so a mailbox someone has filled with large mail slows reading down but cannot stop it.
export interface ImapReadLimits { maxScan: number; maxBodies: number; bodyBytes: number; headerBytes: number; headerBatch: number; passBytes: number; passMs: number; windowDays: number }
export const IMAP_READ_LIMITS: ImapReadLimits = { maxScan: 200, maxBodies: 25, bodyBytes: 256 * 1024, headerBytes: 64 * 1024, headerBatch: 20, passBytes: 8 * 1024 * 1024, passMs: 25_000, windowDays: 7 }

export interface ImapSyncDeps extends ImapDeps {
  now?: number
  master?: Buffer
  resolveMxFor?: (domain: string) => Promise<string[]>
  /** read limits (above) and the connection's time and byte limits (imap-client.ts), both overridable */
  limits?: Partial<ImapReadLimits & ImapLimits>
  /** Unix seconds at the instant an unreadable message is discovered; tests can advance it across awaited IMAP work. */
  clock?: () => number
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
  const attempt = beginImapRead(db, tenantId, box.id)
  const lost = () => imapReadAuthorityLost(db, tenantId, box.id)
  const notEnabled = (): SyncResult => ({ ...out, error: 'reading_not_enabled' })
  // The failure is written on the connection (if it is still this one) and in the audit trail, as a fixed reason only.
  const fail = (state: ImapState, error: string, cursor?: { uidValidity: number; lastUid: number }): SyncResult => {
    recordImapRead(db, tenantId, box.id, { state, now, cursor, attempt })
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
    if (resumed) done.lastUid = box.lastUid!
    const reset = box.uidValidity !== null && box.uidValidity !== inbox.uidValidity
    const base = resumed ? box.lastUid! : 0
    // A new position (first read, or the mailbox was renumbered) starts from a bounded window, not from the mailbox's
    // first message. SINCE compares whole days, so the window opens a day early. It never opens after the last complete
    // read of this mailbox, or, when there was none, after the oldest email sent from it: an answer in between would be lost.
    const unreadSince = box.readAt ?? oldestSendFrom(db, tenantId, box.email) ?? now
    const since = Math.min(now - limits.windowDays * 86400, unreadSince) - 86400
    const uids = resumed ? await session.searchUids({ afterUid: base }) : await session.searchUids({ since })
    if (lost()) return notEnabled()
    if (reset) auditAt(db, tenantId, 'imap_mailbox_reset', 'the mailbox was renumbered by its provider; recent mail is read again', undefined, undefined, now)

    // The mailbox is read in small steps, oldest first, and the position is stored after each one, so whatever ends the
    // pass (its own budget, a slow server, a dropped connection) the next one starts where this one stopped. The first
    // step is a single message: one that cannot be read at all is then skipped by name instead of failing every pass.
    const scan = uids.slice(0, limits.maxScan)
    const started = Date.now()
    let handled = 0, bodies = 0, skipped = 0, lastDate: number | null | undefined
    // Whether another step of at most `worst` bytes fits this pass. The first step always does: every pass moves forward.
    const room = (worst: number) => handled === 0 || (session!.bytesRead() + worst <= limits.passBytes && Date.now() - started <= limits.passMs)
    const past = (uid: number, at?: number | null) => {
      done.lastUid = Math.max(done.lastUid, uid)
      lastDate = at
      handled++
      saveImapPosition(db, tenantId, box.id, { ...done }, attempt)
    }
    // One message bigger than this reader accepts even in part (the server ignored the size asked for). Nothing of it is
    // kept: it is noted for a person and passed over. The note is dated at this callback, after the server work that
    // discovered it, never by the provider's date for the message: that date can predate a send (an import, clock skew)
    // and would let the set's send checks ignore the unread item. Nor does it count as a read of anything: it gives the
    // cursor no date. The connection is closed by then.
    const unreadable = (uid: number) => {
      const discoveredAt = d.clock?.() ?? d.now ?? Math.floor(Date.now() / 1000)
      auditAt(db, tenantId, 'imap_message_unreadable', 'one message in the mailbox was too large to read and was skipped; if you are expecting a reply, check the mailbox', undefined, box.email.trim().toLowerCase(), discoveredAt)
      out.reviews++
      skipped++
      past(uid)
    }
    const tooLarge = (e: unknown) => e instanceof ImapError && e.tooLarge
    let ended = false // the pass stopped before the end of what it meant to scan
    scanning: while (handled < scan.length) {
      const batch = scan.slice(handled, handled + (handled === 0 ? 1 : limits.headerBatch))
      if (!room(batch.length * limits.headerBytes)) { ended = true; break }
      let heads: ImapHeader[]
      try { heads = await session.fetchHeaders(batch, limits.headerBytes) } catch (e) {
        if (!tooLarge(e) || lost()) throw e
        // a batch is retried one message at a time by the passes that follow, which is where the single first step lands
        if (batch.length === 1) unreadable(batch[0])
        ended = true
        break
      }
      if (lost()) return notEnabled()
      const byUid = new Map(heads.map(h => [h.uid, h] as const))
      for (const uid of batch) {
        const head = byUid.get(uid) // none: the message left the mailbox after it was listed
        // header lines that filled their allowance may name a send further on: the message itself decides
        if (head && (head.truncated || imapCandidate(headerBlock(head.headers), senderDomain))) {
          if (bodies >= limits.maxBodies || !room(limits.bodyBytes)) { ended = true; break scanning }
          let message: ImapMessage | undefined
          try { [message] = await session.fetchBodies([uid], limits.bodyBytes) } catch (e) {
            if (!tooLarge(e) || lost()) throw e
            unreadable(uid)
            ended = true
            break scanning
          }
          if (lost()) return notEnabled()
          if (!message) throw new ImapError('protocol') // asked for and not returned: read again next pass, never skipped
          bodies++
          const payload = mimeTree(message.raw)
          const key = messageKey(message.raw, payload.headers?.find(h => h.name.toLowerCase() === 'message-id')?.value)
          let kept: boolean
          try {
            // read in part: the server said the message is bigger, or (no size given) the allowance was filled
            const cut = head.size !== null ? message.raw.length < head.size : message.raw.length >= limits.bodyBytes
            kept = await recordImapMessage(db, tenantId, { id: key, at: message.internalDate, payload, cut }, {
              senderDomain, now, mailboxEmail: box.email, trustedAuthservIds: NO_TRUSTED_SERVERS, resolveMxFor: d.resolveMxFor ?? noMx, authorityLost: lost,
            }, out)
          } catch {
            // The store refused this message: the position stays before it, and the pass is a failed reply check.
            return fail('failed', 'reply_sync_failed', cursor())
          }
          if (!kept || lost()) return notEnabled()
          out.threads++
        }
        past(uid, head?.internalDate)
      }
    }
    // What this pass left for the next: everything listed that it did not get to, and every message it passed over unread.
    // A passed-over message may be an opt-out, so a pass that skipped one is not a complete read: it does not refresh the
    // read time that sending waits on. The position still moves on, so the next pass is not stuck behind it.
    const unread = uids.length - handled
    const remaining = unread + skipped
    // Nothing left: the position is the end of the mailbox as it was opened (a new position skips mail older than the window).
    if (unread === 0 && !ended) done.lastUid = Math.max(done.lastUid, inbox.uidNext - 1)
    if (remaining > 0) {
      out.remaining = remaining
      // read only as far as the stored position, not as of now
      out.freshAsOf = Math.min(now, lastDate ?? box.readAt ?? since)
    }
    if (lost()) return notEnabled()
    recordImapRead(db, tenantId, box.id, { state: 'ok', now, cursor: cursor(true), complete: remaining === 0, attempt })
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
// connection as well (a reply both can see is recorded once: lib/outreach/replies.ts recordReply).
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
