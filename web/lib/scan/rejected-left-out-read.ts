// Refs #754. The companies one search left out because this account rejected them (lib/scan/rejected-left-out.ts).
// Read only. Every read is scoped to the account: another account's search is null here, like one that does not exist.
import type { Db } from '../db/client.ts'
import { readRunReport } from './run-report.ts'
import { listIsPartial, rejectedLeftOut, rejectionIdsIn, type ActiveRejection, type LeftOut } from './rejected-left-out.ts'

// The store is asked only about the rejections this search recorded (a run report keeps a bounded number of
// candidates per attempt), this many ids at a time: never the account's whole feedback history.
export const ACTIVE_CHUNK = 200

export async function readRejectedLeftOut(db: Db, tenantId: string, jobId: string): Promise<{ left_out: LeftOut[]; partial: boolean } | null> {
  const own = await db.get<{ id: string }>('SELECT id FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, tenantId])
  if (!own) return null
  const reports = await readRunReport(db, tenantId, jobId)
  const ids = rejectionIdsIn(reports)
  const active: ActiveRejection[] = []
  for (let i = 0; i < ids.length; i += ACTIVE_CHUNK) {
    const chunk = ids.slice(i, i + ACTIVE_CHUNK)
    active.push(...await db.all<ActiveRejection>(
      `SELECT id, lead_id FROM lead_feedback WHERE tenant_id = ? AND verdict = 'reject' AND reset_at IS NULL AND id IN (${chunk.map(() => '?').join(', ')})`,
      [tenantId, ...chunk]))
  }
  return { left_out: rejectedLeftOut(reports, active), partial: listIsPartial(reports) }
}
