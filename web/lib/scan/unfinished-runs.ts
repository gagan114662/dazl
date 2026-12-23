// GetFoolish/dazl-qa#48: the searches of the last weeks that ended without finishing, for Home (app/app/home-results.tsx). The public
// home page sends a person whose search failed to "previous activity", which is Home: it must show that search and why it stopped.
// Pure, and safe in the browser: it reads the rows GET /api/scan/jobs already returns (lib/scan/history-jobs.ts) and phrases each one
// with the same rule Past scans uses (scan-outcome.ts), so the two pages cannot disagree.
import { scanOutcome, type ScanRecord } from './scan-outcome.ts'
import { FREE_SEARCH_NOT_USED, SAVE_FAILED_MESSAGE, SEARCH_PROBLEM, SPEND_LIMIT, SPEND_LIMIT_NEXT } from '../plain-problem.ts'

export interface UnfinishedRun { id: string; at: number; text: string; href: string; retry: boolean; save_failed?: true; note?: string }

const JOB_ID = /^[0-9a-f]{24}$/
export function unfinishedRuns(jobs: unknown, sinceS: number, max = 3): UnfinishedRun[] {
  const out: UnfinishedRun[] = []
  for (const j of Array.isArray(jobs) ? jobs : []) {
    if (!j || typeof j !== 'object') continue
    const r = j as Partial<ScanRecord> & { created_at?: unknown }
    // a search the person stopped themselves is not a failure to report back to them
    if (r.status !== 'failed' || r.error === 'cancelled' || typeof r.id !== 'string' || !JOB_ID.test(r.id)) continue
    const at = typeof r.created_at === 'number' && Number.isFinite(r.created_at) ? r.created_at : null
    if (at === null || at < sinceS) continue
    // One plain sentence and a rerun of the same search; the recorded cause stays in the scan record.
    const outcome = scanOutcome(r as ScanRecord)
    const note = outcome.free_search_kept ? { note: FREE_SEARCH_NOT_USED } : {}
    if (outcome.save_failed) {
      out.push({ id: r.id, at, text: SAVE_FAILED_MESSAGE, href: `/app/leads?job_id=${r.id}`, retry: false, save_failed: true, ...note })
      continue
    }
    const limit = outcome.spend_limit === true
    out.push({ id: r.id, at, text: limit ? SPEND_LIMIT : SEARCH_PROBLEM, href: limit ? SPEND_LIMIT_NEXT.href : `/app/leads?job_id=${r.id}`, retry: !limit, ...note })
  }
  return out.sort((a, b) => b.at - a.at).slice(0, Math.max(0, max))
}
