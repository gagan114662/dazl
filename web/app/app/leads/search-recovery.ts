// A lost progress read and an interrupted search have different next steps.
// Never treat a truncated or unrelated status as a verdict on the open job.
export function validProgress(value: unknown, jobId: string) {
  if (!value || typeof value !== 'object') return false
  const s = value as Record<string, unknown>
  return (s.job_id == null || s.job_id === jobId) &&
    typeof s.status === 'string' && ['pending', 'running', 'enriching', 'done', 'failed'].includes(s.status) &&
    (s.lead_count == null || (typeof s.lead_count === 'number' && Number.isSafeInteger(s.lead_count) && s.lead_count >= 0)) &&
    (s.run_report == null || Array.isArray(s.run_report)) &&
    (s.live == null || (typeof s.live === 'object' && 'companies' in s.live && Array.isArray(s.live.companies)))
}

// Mirror the stops that retrySearchBody refuses. The server still checks
// every request. A saved result is useful even when rerunning is unavailable.
// #2124: a lost step's cost does not stop a repeat: the failed search was not charged to the person (lib/scan/scan-outcome.ts).
export function interruptedSearch(status: string, cause: unknown, saved: boolean) {
  if (status !== 'failed') return null
  if (cause === 'discovery_save_failed') return 'storage'
  if (cause === 'cancelled') return 'stopped'
  if (cause === 'research_interrupted' && saved) return 'research'
  return saved ? 'interrupted' : null
}

// The cancel route acknowledges a stop explicitly. A connection can fail
// between saving leads and delivering this receipt.
export function keptOnStop(receipt: unknown): number | null {
  if (!receipt || typeof receipt !== 'object') return null
  const result = receipt as Record<string, unknown>
  if (result.cancelled !== true) return null
  if (!('kept_leads' in result)) return 0
  const n = result.kept_leads
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}
