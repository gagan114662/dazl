import type { Db } from '../db/client.ts'
import { readRunReport, readRunReportRows } from './run-report.ts'
import { readSourceRuns } from './status-reads.ts'
import { outcomeInputs } from './progress.ts'
import { emptyExtractionReason } from './extraction-note.ts'

// Server-only. The recorded extraction diagnostic for one of the tenant's own scans that extracted nothing - the same
// sentence the scan status read gives (search results, pages read, what extraction was given, 0 returned). null when the
// scan did not end that way or nothing was recorded. Read-only and owner-scoped (readRunReport joins on the tenant).
export async function recordedEmptyReason(db: Db, tenantId: string, job: { id: string; status: string; error: string | null; candidates?: number | null }): Promise<string | null> {
  const extractedNone = job.error === 'no_candidates' || (job.status === 'done' && job.candidates === 0)
  if (!extractedNone) return null
  return emptyExtractionReason((await readRunReport(db, tenantId, job.id) as { extraction?: never }[] | null)?.at(-1)?.extraction)
}

// The exact spend-refusal reason recorded in the run report's stop block (spend-guard.ts). null when the scan kept no
// stop block or no reason (legacy rows): never proof of any particular reason, so a legacy budget_stopped renders
// neutrally. Read-only and owner-scoped.
export async function recordedStopRefusalReason(db: Db, tenantId: string, job: { id: string; error: string | null }): Promise<string | null> {
  if (job.error !== 'budget_stopped') return null
  return (await readRunReport(db, tenantId, job.id) as { stop?: { spend_refusal_reason?: string | null } | null }[] | null)?.at(-1)?.stop?.spend_refusal_reason ?? null
}

// GetFoolish/dazl-qa#48: what the person can do about a refusal the provider proved, as the run recorded it in the stop block
// (their key, our service, or the request itself). null when not recorded. Read-only and owner-scoped.
export async function recordedProviderStop(db: Db, tenantId: string, job: { id: string; error: string | null }) {
  if (job.error !== 'provider_rejected' && job.error !== 'key_rejected' && job.error !== 'provider_rate_limited') return { provider_refusal: null }
  const { provider_refusal, retry_at, discovery_answered } = outcomeInputs((await readRunReport(db, tenantId, job.id) as unknown[] | null)?.at(-1), [], 'failed')
  return {
    provider_refusal: provider_refusal ?? null,
    ...(discovery_answered ? { discovery_answered } : {}),
    ...(job.error === 'provider_rate_limited' && provider_refusal === 'service' && Number.isSafeInteger(retry_at) &&
      retry_at != null && retry_at > 0 && retry_at <= 8_640_000_000_000 ? { retry_at } : {}),
  }
}

// GetFoolish/dazl-qa#14: what made a FINISHED scan's result partial, as recorded (a source that answered in part, or a discovery run
// that was cut short), in the same words the scan's own status read gives (lib/scan/status-read-service.ts: the current attempt's
// report and source rows through outcomeInputs). The lists of past scans (Leads history, Campaigns, Home) are built from records that
// never carried this, so a cut-short scan read there as an ordinary result. Empty when the scan is not finished, nothing was recorded
// or the record cannot be read: never a guess. Read-only and owner-scoped (both reads join on the tenant).
export async function recordedPartialSources(db: Db, tenantId: string, job: { id: string; status: string }): Promise<string[]> {
  if (job.status !== 'done') return []
  try {
    const row = await db.get<{ attempts: number | string | null }>('SELECT attempts FROM scan_jobs WHERE id = ? AND user_id = ?', [job.id, tenantId])
    if (!row) return []
    const attempt = Number(row.attempts)
    const report = (await readRunReportRows(db, tenantId, job.id))?.findLast(r => Number(r.attempt) === attempt)?.report ?? null
    // the source rows are optional here: a store without them still reads the report's own account of the run
    let runs: unknown[] = []
    try { runs = await readSourceRuns(db, tenantId, job.id) } catch { /* no source rows recorded */ }
    const current = runs.filter(r => Number((r as { attempt?: unknown }).attempt) === attempt)
    return outcomeInputs(report, current as Parameters<typeof outcomeInputs>[1], 'done').partial_sources
  } catch { return [] }
}
