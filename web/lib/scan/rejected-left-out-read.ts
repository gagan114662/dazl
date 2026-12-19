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
  // lead_feedback.lead_id is not a foreign key: it still names a lead after that lead is deleted. Undo releases a lead,
  // so it is offered only for a lead this account still has. Asked the same bounded way, through the lead's own search.
  const leadIds = [...new Set(active.map(row => row.lead_id).filter((id): id is string => !!id))]
  const kept = new Set<string>()
  for (let i = 0; i < leadIds.length; i += ACTIVE_CHUNK) {
    const chunk = leadIds.slice(i, i + ACTIVE_CHUNK)
    const rows = await db.all<{ id: string }>(
      `SELECT l.id FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE j.user_id = ? AND l.id IN (${chunk.map(() => '?').join(', ')})`,
      [tenantId, ...chunk])
    for (const row of rows) kept.add(row.id)
  }
  const undoable = active.map(row => ({ id: row.id, lead_id: row.lead_id && kept.has(row.lead_id) ? row.lead_id : null }))
  return { left_out: rejectedLeftOut(reports, undoable), partial: listIsPartial(reports) }
}
