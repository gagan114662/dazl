// A scheduled search the model provider refused at its very start runs again when the provider has room, instead of waiting a day or a
// week for its next turn. Only when nothing ran: every question it sent, in every attempt, was refused for the provider's rate limit
// with proof (lib/llm/gateway-busy.ts provenProviderLimit). A search with any step already run is never put back: it would pay for
// those steps twice. Nothing here starts a search; it only moves the play's own next run earlier, and every rule of the scheduler
// (paused, quota, the free plan's one search a day) still decides whether that run starts.
import type Database from 'better-sqlite3'

// In a row, for one play: after that it waits for its own next run, until a run of it ends some other way.
export const MAX_PUT_BACKS = 3
const UNKNOWN_WAIT_S = 3600 // the provider gave no time

// Called inside the transaction that ends the job, after the job's own row says how it ended.
export function putBackScheduled(db: Database.Database, job: { id: string; user_id: string; watch_id?: string | null }, limit: { retryAt: number | null; calls: number }, now: number): boolean {
  // 'refused' rows were stopped before they were sent. Anything else that is not one of the proven refusals may have run.
  const { n } = db.prepare("SELECT count(*) AS n FROM scan_spend_calls WHERE scan_job_id = ? AND status <> 'refused'").get(job.id) as { n: number }
  if (n === 0 || n !== limit.calls) return false
  const monitor = job.watch_id ? undefined : monitorOf(db, job.id)
  if (!job.watch_id && !monitor) return false
  const recent = (job.watch_id
    ? db.prepare('SELECT error FROM scan_jobs WHERE watch_id = ? AND user_id = ? ORDER BY created_at DESC, insert_seq DESC LIMIT ?').all(job.watch_id, job.user_id, MAX_PUT_BACKS + 1)
    : db.prepare('SELECT j.error FROM monitor_runs r JOIN scan_jobs j ON j.id = r.job_id WHERE r.monitor_id = ? AND j.user_id = ? ORDER BY j.created_at DESC, j.insert_seq DESC LIMIT ?').all(monitor, job.user_id, MAX_PUT_BACKS + 1)) as { error: string | null }[]
  if (recent.length > MAX_PUT_BACKS && recent.every(r => r.error === 'provider_rate_limited')) return false
  const at = Math.max(limit.retryAt ?? now + UNKNOWN_WAIT_S, now)
  const moved = job.watch_id
    ? db.prepare('UPDATE watches SET next_run_at = ? WHERE id = ? AND user_id = ? AND active = 1 AND next_run_at > ?').run(at, job.watch_id, job.user_id, at)
    : db.prepare('UPDATE monitors SET next_run_at = ? WHERE id = ? AND user_id = ? AND enabled = 1 AND next_run_at > ?').run(at, monitor, job.user_id, at)
  return moved.changes === 1
}

function monitorOf(db: Database.Database, jobId: string): string | undefined {
  try { return (db.prepare('SELECT monitor_id AS id FROM monitor_runs WHERE job_id = ?').get(jobId) as { id: string } | undefined)?.id }
  catch (e) { if (/no such table/i.test(String(e))) return undefined; throw e } // a store without monitors has none to move
}
