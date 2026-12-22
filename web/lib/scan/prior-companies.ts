import type { Db } from '../db/client.ts'

export function readWatchExclusions(db: Db, tenantId: string, watchId: string) {
  return db.all<{ company: string; company_domain: string | null }>(`
    SELECT l.company, l.company_domain FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
    WHERE j.user_id = ? AND j.watch_id = ? AND l.company <> ''
    GROUP BY l.company, l.company_domain
    ORDER BY max(l.created_at) DESC, l.company, l.company_domain NULLS LAST LIMIT 80`, [tenantId, watchId])
}

type Continuation = { id: string; user_id: string; query?: string | null; icp?: string | null }

// A retry key is a hint, not authorization. Follow it only through matching, interrupted searches in the same workspace.
export async function readInterruptedCompanies(db: Db, job: Continuation, offer: string | null): Promise<string[]> {
  if (!offer) return []
  // CAST puts the nullable profile parameter where the Db lexer recognizes a value after DISTINCT FROM.
  const rows = await db.all<{ company: string }>(`
    WITH RECURSIVE attempts(id, operation_key) AS (
      SELECT id, operation_key FROM scan_jobs WHERE id = ? AND user_id = ? AND operation_key LIKE 'retry:%'
      UNION
      SELECT j.id, j.operation_key FROM attempts a JOIN scan_jobs j ON j.id = substr(a.operation_key, 7, 24)
       WHERE substr(a.operation_key, 1, 6) = 'retry:' AND substr(a.operation_key, 31, 1) = ':' AND length(a.operation_key) = 67
         AND j.user_id = ? AND j.status = 'failed' AND j.error = 'research_interrupted'
         AND j.query = ? AND COALESCE(NULLIF(j.offer, ''), j.seller) = ? AND j.icp IS NOT DISTINCT FROM CAST(? AS TEXT) AND j.watch_id IS NULL
    )
    SELECT DISTINCT l.company FROM attempts a JOIN leads l ON l.scan_job_id = a.id
     WHERE a.id <> ? AND l.source_kind = 'discover' AND l.review_reason IS NULL
       AND l.quarantined_at IS NULL AND (l.fit IS NULL OR l.fit > 1)
       AND NOT EXISTS (SELECT 1 FROM lead_enrichments h WHERE h.tenant_id = ? AND h.lead_id = l.id AND h.connector = 'scan:gate' AND h.kind = 'gate_failed')
  `, [job.id, job.user_id, job.user_id, job.query ?? null, offer, job.icp ?? null, job.id, job.user_id])
  return rows.map(row => row.company)
}
