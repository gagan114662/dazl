// #1910: which company list a search has. Only its id and counts are stored, beside the search's progress (scan_jobs.live_progress),
// so thousands of companies cost a few hundred bytes here; the companies themselves are read a page at a time from the search host.
// It is written the moment the list is ready and is never cleared, so it outlives research that fails or stops at a limit.
import type { Db } from '../db/client.ts'
import type { LiveProgress } from './live-progress.ts'
import { companyList, type CompanyList } from '../search/company-base.ts'

const MAX_STORED = 6000 // the column's own limit (store.ts)

function stored(raw: unknown): { list: CompanyList | null; progress: Record<string, unknown> } {
  try {
    const { list, ...progress } = JSON.parse(String(raw)) as Record<string, unknown>
    return { list: companyList(list), progress }
  } catch { return { list: null, progress: {} } }
}
/** What the column holds after a change: new progress keeps the list, and a list keeps the progress. Names go before the limit is passed. */
export function withCompanyList(raw: string | null, change: { list?: CompanyList; progress?: LiveProgress }): string {
  const before = stored(raw), list = change.list ?? before.list
  const progress: Record<string, unknown> = { ...(change.progress ?? before.progress) }
  const write = () => JSON.stringify({ ...progress, ...(list ? { list } : {}) })
  while (write().length > MAX_STORED && Array.isArray(progress.companies) && progress.companies.length) progress.companies = progress.companies.slice(0, -1)
  return write()
}

/** undefined: no such search in this account. null: the search has no list (yet). */
export async function readCompanyList(db: Db, tenantId: string, jobId: string): Promise<{ list: CompanyList | null; running: boolean } | undefined> {
  const row = await db.get<{ live_progress: string | null; status: string }>('SELECT live_progress, status FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, tenantId])
  return row && { list: stored(row.live_progress).list, running: row.status === 'pending' || row.status === 'running' }
}
