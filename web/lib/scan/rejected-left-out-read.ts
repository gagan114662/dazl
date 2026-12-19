// Refs #754. The companies one search left out because this account rejected them (lib/scan/rejected-left-out.ts).
// Read only. Every read is scoped to the account: another account's search is null here, like one that does not exist.
import type { Db } from '../db/client.ts'
import { readRunReport } from './run-report.ts'
import { listIsPartial, rejectedLeftOut, type ActiveRejection, type LeftOut } from './rejected-left-out.ts'

export async function readRejectedLeftOut(db: Db, tenantId: string, jobId: string): Promise<{ left_out: LeftOut[]; partial: boolean } | null> {
  const own = await db.get<{ id: string }>('SELECT id FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, tenantId])
  if (!own) return null
  const reports = await readRunReport(db, tenantId, jobId)
  if (!reports) return { left_out: [], partial: false }
  const active = await db.all<ActiveRejection>("SELECT id, lead_id FROM lead_feedback WHERE tenant_id = ? AND verdict = 'reject' AND reset_at IS NULL", [tenantId])
  return { left_out: rejectedLeftOut(reports, active), partial: listIsPartial(reports) }
}
