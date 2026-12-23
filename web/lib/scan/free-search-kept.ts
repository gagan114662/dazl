import { failedUncharged, type LedgerRow } from '../billing/trial-budget.ts'
import { PRO_PLAN_SQL } from '../billing/pro-allowance.ts'
import type { Db } from '../db/client.ts'

// #1862 #1727: which of these failed searches were free searches that did not use one up, so the page can say so. Decided by the
// rule the free-search count itself uses (failedUncharged: failed, not stopped by the person, its run settled). A search on the
// account's own key, on a paid plan, still settling, or that could not be read is left out: nothing is said about it.
export async function freeSearchesKept(db: Db, tenantId: string, jobIds: string[]): Promise<Set<string>> {
  if (!jobIds.length) return new Set()
  try {
    if (await db.get(PRO_PLAN_SQL, [tenantId])) return new Set()
    const rows = await db.all<LedgerRow & { job_id: string }>(
      `SELECT r.job_id, r.tenant_id, r.kind, r.reserve_usd, r.day, r.settled_at, r.settled_attempt, j.status, j.error, j.attempts, j.spend_reserved_usd
       FROM trial_reservations r JOIN scan_jobs j ON j.id = r.job_id AND j.user_id = r.tenant_id
       WHERE r.tenant_id = ? AND j.funded_by = 'trial' AND r.job_id IN (${jobIds.map(() => '?').join(',')})`, [tenantId, ...jobIds])
    return new Set(rows.filter(failedUncharged).map(r => r.job_id))
  } catch { return new Set() }
}
