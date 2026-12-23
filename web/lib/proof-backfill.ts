import type { Db, Tx, TxBody } from './db/client.ts'
import { discoverContact } from './discover/card.ts'
import { pageIsGone } from './discover/check.ts'
import { fetchPublicHtml } from './net/public-fetch.ts'
import { htmlToText } from './scan/fetch-page.ts'

type Lead = { id: string; source_url: string; name: string; review_reason: string | null; person_value: string | null; human_confirmed_at: number | string | null }
type Outcome = 'quarantined' | 'confirmed_gone' | 'blocked' | 'unnamed'
// What the Leads page shows for a lead this recheck rejects (it prints a reason that starts "Rejected").
export const PROOF_GONE_REASON = 'Rejected: the proof page no longer exists'
// A removal notice is trusted only on a short page: a long live page can mention a removed product or a closed role.
const SHORT_PAGE = 1500
interface Options { tenantId: string; execute: boolean; readPage?: typeof fetchPublicHtml }
const BATCH_SIZE = 50
const ELIGIBLE = `FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
  WHERE j.user_id = ? AND j.status = 'done' AND l.source_kind = 'discover'
    AND l.quarantined_at IS NULL AND l.evidence_purged_at IS NULL`
const LEAD = `SELECT l.id, l.source_url, l.name, l.review_reason, l.human_confirmed_at,
    (SELECT e.value FROM lead_enrichments e WHERE e.tenant_id = j.user_id
      AND e.lead_id = l.id AND e.connector = 'discover' AND e.kind = 'person'
      AND e.value <> '' ORDER BY e.retrieved_at, e.id LIMIT 1) AS person_value
  ${ELIGIBLE} AND l.id = ?`

// A read that failed for any other reason (timeout, 429, 5xx, DNS) says nothing about the page: its lead is left as it is.
function proofGone(page: Awaited<ReturnType<typeof fetchPublicHtml>> | null): boolean {
  const text = page && 'html' in page ? htmlToText(page.html).text.replace(/\s+/g, ' ').trim() : null
  return page?.status === 404 || page?.status === 410 || (text !== null && text.length < SHORT_PAGE && pageIsGone(text))
}

function reviewOutcome(lead: Lead, blocked: boolean): Exclude<Outcome, 'quarantined' | 'confirmed_gone'> | null {
  if (lead.review_reason !== null) return null
  if (blocked && lead.human_confirmed_at === null) return 'blocked'
  const enrichments = lead.person_value ? [{ kind: 'person', connector: 'discover', value: lead.person_value }] : []
  const person = discoverContact({ source_kind: 'discover', name: lead.name, enrichments })?.person
  return person ? null : 'unnamed'
}

function serializationConflict(error: unknown): boolean {
  let cause: unknown = error
  for (let depth = 0; depth < 4 && cause; depth++) {
    if (typeof cause === 'object' && (cause as { code?: unknown }).code === '40001') return true
    cause = typeof cause === 'object' && 'cause' in cause ? (cause as { cause?: unknown }).cause : null
  }
  return false
}

// #1701: one pass over a workspace's stored discovery leads. Only the original public proof URL is read. A page that is gone
// rejects the lead (page_not_found); a page that refuses the read moves an unconfirmed lead to review (blocked_by_site).
export async function recheckDiscoveryProof(db: Db, { tenantId, execute, readPage = fetchPublicHtml }: Options) {
  const counts = { checked: 0, quarantined: 0, confirmed_gone: 0, blocked: 0, unnamed: 0 }
  let after = ''
  while (true) {
    const batch = await db.all<Pick<Lead, 'id' | 'source_url'>>(
      `SELECT l.id, l.source_url ${ELIGIBLE} AND l.id > ? ORDER BY l.id LIMIT ?`, [tenantId, after, BATCH_SIZE],
    )
    for (const saved of batch) {
      after = saved.id
      const page = await readPage(saved.source_url).catch(() => null)
      counts.checked++
      const gone = proofGone(page)
      const blocked = page?.status === 401 || page?.status === 403
      if (!execute) {
        const lead = await db.get<Lead>(LEAD, [tenantId, saved.id])
        if (lead?.source_url === saved.source_url) {
          // a lead a person confirmed is never rejected by the recheck: it is counted for the operator to look at
          const outcome = gone ? (lead.human_confirmed_at === null ? 'quarantined' : 'confirmed_gone') : reviewOutcome(lead, blocked)
          if (outcome) counts[outcome]++
        }
        continue
      }

      // Fetch outside the transaction, then re-read the row and its contact before changing its state.
      const outcome = await db.tx<Outcome | null>(function* (tx) {
        const lead = yield* tx.get<Lead>(LEAD, [tenantId, saved.id])
        if (!lead || lead.source_url !== saved.source_url) return null
        if (gone) {
          if (lead.human_confirmed_at !== null) return 'confirmed_gone'
          const updated = yield* tx.run(
            'UPDATE leads SET quarantined_at = ?, quarantine_reason = ? WHERE id = ? AND quarantined_at IS NULL AND human_confirmed_at IS NULL AND source_url = ?',
            [Math.floor(Date.now() / 1000), PROOF_GONE_REASON, lead.id, lead.source_url],
          )
          return updated.changes === 1 ? 'quarantined' : null
        }
        // Preserve other existing holds. A successful fetch never promotes a lead.
        const outcome = reviewOutcome(lead, blocked)
        if (!outcome) return null
        // A lead with no named person is only counted: the card already keeps it out of Ready as "no contact" (lib/discover/card.ts).
        if (outcome === 'unnamed') return outcome
        const updated = yield* tx.run(
          "UPDATE leads SET review_reason = 'blocked_by_site' WHERE id = ? AND quarantined_at IS NULL AND human_confirmed_at IS NULL AND review_reason IS NULL AND source_url = ?",
          [lead.id, lead.source_url],
        )
        return updated.changes === 1 ? outcome : null
      }, 'serializable')
      if (outcome) counts[outcome]++
    }
    if (batch.length < BATCH_SIZE) return counts
  }
}

// #1701: recheckDiscoveryProof is run by hand, so a proof page that dies after a run kept showing on its saved lead. The scheduler
// tick reads a few saved leads' proof each run, across workspaces (20 a tick: with a tick every 5 minutes that is about 5,800 reads a
// day). It reads them in the order they were saved (leads.insert_seq, indexed) from where the last tick stopped, and starts again at
// the first lead after the last, so the page that has waited longest since its last read goes first and every page is read before
// any page is read twice; a random pick left many gone pages unread. A lead that becomes readable behind the position (its scan
// finished after the position passed it, or a person put it back) waits for the next round, so no page waits more than two rounds.
// Where the last tick stopped is one global row in work_queue_meta (READ_POSITION: a lead's insert_seq, no tenant data). It moves
// past a lead only once every lead before it in the tick has answered, so a page whose read the time limit cut off is the first one
// the next tick reads. A write that throws leaves the position where it was, and the next tick reads the same leads again.
// It rejects only a lead whose page is gone; a page that refuses the read (401/403) is left shown, because the scan already read
// that page and a site that turns away automated reads usually still opens for the person. A lead a person put back with Undo is
// not rejected again: that release is recorded only in the audit trail (app/api/leads/[lead]/quarantine/route.ts), which is read
// for a gone page alone, so a tick makes at most a few such reads. An audit write that failed, or an audit retention that purged
// the record, lets a later tick reject that lead again (Undo still works).
// The tick holds its lease through this step, the same lease its follow-up sends run under, so slow sites must not hold it for
// minutes: pages are read READS_AT_ONCE at a time, and READ_BUDGET_MS after the step starts no read or rejection begins. A lead whose
// page had not answered by then is left as it is; only a rejection already under way finishes, then the read position is written, so
// a tick that always runs out of time still moves on. fetchPublicHtml takes no abort signal, so a read left behind ends at its own
// timeout (8 s, under the budget, so the first pages a tick reads answer within it) and its answer is dropped.
// tally counts each rejection as it commits: when a later lead's write throws, the caller still knows how many leads were rejected.
const READS_AT_ONCE = 4
const READ_BUDGET_MS = 20_000
const READ_POSITION = 'gone-proof:after'
const SAVED_PROOF = `SELECT l.id, l.source_url, l.insert_seq AS seq, j.user_id AS tenant_id FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
  WHERE j.status = 'done' AND l.source_kind = 'discover' AND l.quarantined_at IS NULL AND l.evidence_purged_at IS NULL
    AND l.human_confirmed_at IS NULL`
export async function rejectGoneProof(db: Db, { limit = 20, fence, readPage = fetchPublicHtml, tally = { rejected: 0 }, atOnce = READS_AT_ONCE, budgetMs = READ_BUDGET_MS }: { limit?: number; fence?: (t: Tx) => TxBody<void>; readPage?: typeof fetchPublicHtml; tally?: { rejected: number }; atOnce?: number; budgetMs?: number } = {}) {
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), budgetMs)
  const timeUp = new Promise<null>(resolve => stop.signal.addEventListener('abort', () => resolve(null), { once: true }))
  try {
    type Picked = Pick<Lead, 'id' | 'source_url'> & { tenant_id: string; seq: number | string }
    const after = Number((await db.get<{ v: number | string }>('SELECT v FROM work_queue_meta WHERE k = ?', [READ_POSITION]))?.v ?? 0)
    const ahead = await db.all<Picked>(`${SAVED_PROOF} AND l.insert_seq > ? ORDER BY l.insert_seq LIMIT ?`, [after, limit])
    const picked = ahead.length < limit
      ? ahead.concat(await db.all<Picked>(`${SAVED_PROOF} AND l.insert_seq <= ? ORDER BY l.insert_seq LIMIT ?`, [after, limit - ahead.length]))
      : ahead
    const answered: boolean[] = []
    let next = 0
    const reader = async () => {
      while (next < picked.length && !stop.signal.aborted) {
        const at = next++
        const lead = picked[at]
        const page = await Promise.race([readPage(lead.source_url).catch(() => null), timeUp])
        if (stop.signal.aborted) continue
        answered[at] = true
        if (!proofGone(page)) continue
        // Awaited before the add: `tally.rejected += await …` reads the count before the await, so two readers would overwrite each other.
        let rejected = 0
        try {
          rejected = await db.tx(function* (tx) {
            if (fence) yield* fence(tx)
            if (yield* tx.get("SELECT 1 AS released FROM audit_events WHERE tenant_id = ? AND action = 'pipeline.released' AND resource_type = 'lead' AND resource_id = ? LIMIT 1",
              [lead.tenant_id, lead.id])) return 0
            return (yield* tx.run(
              `UPDATE leads SET quarantined_at = ?, quarantine_reason = ? WHERE id = ? AND source_url = ?
                 AND quarantined_at IS NULL AND evidence_purged_at IS NULL AND human_confirmed_at IS NULL`,
              [Math.floor(Date.now() / 1000), PROOF_GONE_REASON, lead.id, lead.source_url],
            )).changes
          }, 'serializable')
        } catch (error) {
          // PostgreSQL aborts this serializable decision when Undo commits after the marker read. Do not retry the
          // rejection: the lead stays unread, so the read position does not move past it and a later read sees the durable
          // release marker, while this tick leaves the lead as the person chose.
          if (db.kind !== 'pg' || !serializationConflict(error)) throw error
          answered[at] = false
        }
        tally.rejected += rejected
      }
    }
    // A write that throws (a lost lease above all) stops the other readers before their next lead. allSettled, not all: the
    // step returns or throws only once every reader is done, so no write commits after the caller has read the tally.
    const ends = await Promise.allSettled(Array.from({ length: atOnce }, () => reader().catch(e => { stop.abort(); throw e })))
    const failed = ends.find((end): end is PromiseRejectedResult => end.status === 'rejected')
    if (failed) throw failed.reason
    let reached = 0
    while (answered[reached]) reached++
    if (reached > 0) {
      const seq = Number(picked[reached - 1].seq)
      await db.tx(function* (tx) {
        if (fence) yield* fence(tx)
        yield* tx.run('INSERT INTO work_queue_meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [READ_POSITION, seq])
      })
    }
    return tally.rejected
  } finally { clearTimeout(timer) }
}
