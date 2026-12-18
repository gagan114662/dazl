// First-party only. The browser may report what it rendered, never a time,
// customer, lead, query or count. This signal cannot change lead eligibility.
import type { Db } from '../db/client.ts'
import { discoverReady } from '../discover/card.ts'
import { discoverStatesForDb } from '../discover/state-db.ts'

export type SearchPhase = 'view' | 'shown' | 'ready' | 'left'
const phases = new Set(['view', 'shown', 'ready', 'left'])

export function isSearchView(body: unknown): body is { event: 'search_view'; job_id: string; phase: SearchPhase } {
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 3) return false
  const v = body as Record<string, unknown>
  return v.event === 'search_view' && typeof v.job_id === 'string' && /^[a-f0-9]{24}$/.test(v.job_id)
    && typeof v.phase === 'string' && phases.has(v.phase)
}

// Idempotent under multiple tabs, retries, React remounts and out-of-order
// delivery. Ignore historical visits after a day. A Ready receipt also proves
// the list rendered, so it works even if a prior receipt was lost.
export async function recordSearchView(db: Db, tenant: string, body: unknown, now = Math.floor(Date.now() / 1000)): Promise<void> {
  if (!isSearchView(body)) return
  const { job_id: id, phase } = body
  const scope = [tenant, id, now - 86400, now]
  if (phase === 'view' || phase === 'left') {
    if (phase === 'left') {
      await db.run(`UPDATE scan_jobs SET search_left_at = ?
        WHERE user_id = ? AND id = ? AND search_accepted_at BETWEEN ? AND ? AND search_left_at IS NULL`, [now, ...scope])
    } else {
      await db.run(`UPDATE scan_jobs SET search_viewed_at = ?
        WHERE user_id = ? AND id = ? AND search_accepted_at BETWEEN ? AND ? AND search_viewed_at IS NULL`, [now, ...scope])
    }
    return
  }

  // Only verify the more expensive Ready transition once. The UI uses
  // discoverHeat (discoverReady) on the filtered list on the Leads page.
  let ready = false
  if (phase === 'ready') {
    const pending = await db.get(`SELECT 1 FROM scan_jobs WHERE user_id = ? AND id = ?
      AND search_accepted_at BETWEEN ? AND ? AND search_saved_at <= ? AND search_ready_at IS NULL`, [...scope, now])
    if (!pending) return
    const states = (await discoverStatesForDb(db, tenant, [id], new Date(now * 1000))).get(id)
    ready = !!states && [...states.values()].some(discoverReady)
  }
  await db.run(`UPDATE scan_jobs SET
      search_viewed_at = COALESCE(search_viewed_at, ?),
      search_shown_at = COALESCE(search_shown_at, ?),
      search_ready_at = COALESCE(search_ready_at, ?)
    WHERE user_id = ? AND id = ? AND search_accepted_at BETWEEN ? AND ? AND search_saved_at <= ?
      AND (search_shown_at IS NULL OR (? = 1 AND search_ready_at IS NULL))
      AND EXISTS (SELECT 1 FROM leads l WHERE l.scan_job_id = scan_jobs.id AND l.quarantined_at IS NULL
        AND l.review_reason IS NULL AND l.company <> '')`,
    [now, now, ready ? now : null, ...scope, now, ready ? 1 : 0])
}
