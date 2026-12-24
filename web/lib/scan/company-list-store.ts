// #1910: which company list a search has. Only its id and counts are stored, beside the search's progress (scan_jobs.live_progress),
// so thousands of companies cost a few hundred bytes here; the companies themselves are read a page at a time from the search host.
// It is written the moment the list is ready and is never cleared, so it outlives research that fails or stops at a limit.
// #2609: the planner's reading of the request (lib/discover/request-reading.ts) is kept the same way, from the moment the search plans,
// with the attempt that planned it, so the lead card has it while the search runs and however the search ends.
import type { Db } from '../db/client.ts'
import type { LiveProgress } from './live-progress.ts'
import { companyList, type CompanyList } from '../search/company-base.ts'
import { REQUEST_KINDS, type RequestReading } from '../discover/request-reading.ts'

const MAX_STORED = 6000 // the column's own limit (store.ts)

export interface StoredReading { attempt: number; reading: RequestReading }

function storedReading(raw: unknown): StoredReading | null {
  if (!raw || typeof raw !== 'object') return null
  const { attempt, reading } = raw as { attempt?: unknown; reading?: unknown }
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || !reading || typeof reading !== 'object') return null
  const r = reading as Record<string, unknown>
  if (!REQUEST_KINDS.every(kind => typeof r[kind] === 'boolean') || (r.path !== 'model' && r.path !== 'grammar')) return null
  return { attempt, reading: { hiring: r.hiring as boolean, new_leader: r.new_leader as boolean, company_event: r.company_event as boolean, pain_post: r.pain_post as boolean, path: r.path } }
}

function stored(raw: unknown): { list: CompanyList | null; reading: StoredReading | null; progress: Record<string, unknown> } {
  try {
    const { list, reading, ...progress } = JSON.parse(String(raw)) as Record<string, unknown>
    return { list: companyList(list), reading: storedReading(reading), progress }
  } catch { return { list: null, reading: null, progress: {} } }
}
/** What the column holds after a change: new progress keeps the list and the reading, and each of those keeps the rest. Names go before the limit is passed. */
export function withCompanyList(raw: string | null, change: { list?: CompanyList; progress?: LiveProgress; reading?: StoredReading }): string {
  const before = stored(raw), list = change.list ?? before.list, reading = change.reading ?? before.reading
  const progress: Record<string, unknown> = { ...(change.progress ?? before.progress) }
  const write = () => JSON.stringify({ ...progress, ...(list ? { list } : {}), ...(reading ? { reading } : {}) })
  while (write().length > MAX_STORED && Array.isArray(progress.companies) && progress.companies.length) progress.companies = progress.companies.slice(0, -1)
  return write()
}

/** The planner's reading kept beside a search's progress, or null when its plan gave none (or the search planned before it was kept). */
export const readStoredReading = (raw: string | null | undefined): StoredReading | null => raw ? stored(raw).reading : null

/** undefined: no such search in this account. null: the search has no list (yet). */
export async function readCompanyList(db: Db, tenantId: string, jobId: string): Promise<{ list: CompanyList | null; running: boolean } | undefined> {
  const row = await db.get<{ live_progress: string | null; status: string }>('SELECT live_progress, status FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, tenantId])
  return row && { list: stored(row.live_progress).list, running: row.status === 'pending' || row.status === 'running' }
}
