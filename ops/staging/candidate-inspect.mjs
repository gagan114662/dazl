import { DatabaseSync } from 'node:sqlite'

const [, , scanId] = process.argv
const db = new DatabaseSync('/state/app.db', { readOnly: true })
try {
  // One snapshot keeps the job, queue claim, and charge rows on the same side of a worker's commit.
  db.exec('PRAGMA busy_timeout = 2000; BEGIN')
  const fields = `id, status, attempts, claimed_at, finished_at,
    CASE WHEN error IN ('accounting_uncertain', 'accounting_failed', 'research_interrupted', 'timeout', 'budget_stopped')
      THEN error WHEN error IS NOT NULL THEN 'other_error' END AS error,
    (SELECT count(*) FROM leads WHERE scan_job_id = scan_jobs.id) AS leads`
  if (!scanId) {
    console.log(JSON.stringify({ scans: db.prepare(`SELECT ${fields} FROM scan_jobs ORDER BY created_at DESC, id LIMIT 20`).all() }, null, 2))
  } else {
    const scan = db.prepare(`SELECT ${fields} FROM scan_jobs WHERE id = ?`).get(scanId)
    if (!scan) throw new Error('scan not found in this run')
    const queue = db.prepare(`SELECT status, attempts, claimed_by, lease_expires_at, claim_log
      FROM work_queue WHERE kind = 'scan' AND id = ?`).get(scanId)
    if (queue) queue.claim_log = JSON.parse(queue.claim_log ?? '[]').map(({ attempt, by, at }) => ({ attempt, by, at }))
    const calls = db.prepare(`SELECT id, attempt, kind, status, reason, reserve_usd, actual_usd, created_at, settled_at
      FROM scan_spend_calls WHERE scan_job_id = ? ORDER BY created_at, id`).all(scanId)
    const searches = db.prepare(`SELECT id, attempt, allowance, used FROM scan_native_search_calls
      WHERE scan_job_id = ? ORDER BY attempt, id`).all(scanId)
    console.log(JSON.stringify({ scan, queue: queue ?? null, calls, native_search: searches }, null, 2))
  }
} finally {
  db.close()
}
