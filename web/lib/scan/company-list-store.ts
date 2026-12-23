// #1910: which company list a search has. Only its id and counts are stored, beside the search's progress (scan_jobs.live_progress),
// so thousands of companies cost a few hundred bytes here; the companies themselves are read a page at a time from the search host.
// It is written the moment the list is ready and is never cleared, so it outlives research that fails or stops at a limit.
import type Database from 'better-sqlite3'
import type { Db } from '../db/client.ts'
import type { LiveProgress } from './live-progress.ts'
import { companyList, type CompanyList } from '../search/company-base.ts'

const MAX_STORED = 6000 // the column's own limit (store.ts)
type Attempt = { id: string; user_id: string; attempts: number }

function stored(raw: unknown): { list: CompanyList | null; progress: Record<string, unknown> } {
  try {
    const { list, ...progress } = JSON.parse(String(raw)) as Record<string, unknown>
    return { list: companyList(list), progress }
  } catch { return { list: null, progress: {} } }
}
function save(db: Database.Database, job: Attempt, change: { list?: CompanyList; progress?: LiveProgress }): void {
  const own = "id = ? AND user_id = ? AND status = 'running' AND attempts = ?", key = [job.id, job.user_id, job.attempts]
  const row = db.prepare(`SELECT live_progress FROM scan_jobs WHERE ${own}`).get(...key) as { live_progress: string | null } | undefined
  if (!row) return
  const before = stored(row.live_progress), list = change.list ?? before.list
  const progress: Record<string, unknown> = { ...(change.progress ?? before.progress) }
  const write = () => JSON.stringify({ ...progress, ...(list ? { list } : {}) })
  while (write().length > MAX_STORED && Array.isArray(progress.companies) && progress.companies.length) progress.companies = progress.companies.slice(0, -1)
  db.prepare(`UPDATE scan_jobs SET live_progress = ? WHERE ${own}`).run(write(), ...key)
}
export const saveLiveProgress = (db: Database.Database, job: Attempt, progress: LiveProgress): void => save(db, job, { progress })
export const saveCompanyList = (db: Database.Database, job: Attempt, list: CompanyList): void => save(db, job, { list })

/** undefined: no such search in this account. null: the search has no list (yet). */
export async function readCompanyList(db: Db, tenantId: string, jobId: string): Promise<{ list: CompanyList | null; running: boolean } | undefined> {
  const row = await db.get<{ live_progress: string | null; status: string }>('SELECT live_progress, status FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, tenantId])
  return row && { list: stored(row.live_progress).list, running: row.status === 'pending' || row.status === 'running' }
}
