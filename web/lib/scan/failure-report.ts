// A scan that ends 'failed' for a fault reports ONE event through the error reporter (lib/ops/errors.ts captureError,
// the same one a crashed scan uses: lib/scan/crash.ts). Before this, only a crash reached it: a scan the provider rate
// limited, whose key was rejected, that timed out or whose spend could not be accounted for ended quietly.
//
// What the event carries, and nothing else: the failure code, the scan job id, the attempt number, the provider
// error class (a fixed word) and, when the provider answered, its HTTP status and error type (a fixed word). Never the request, the query, an email, a company, lead data, the tenant id or a
// provider's message. A job error that is not a known code (the runner stores a provider message for a scan whose
// retries ran out) is reported as 'unlisted': the text is never sent.
//
// Where it goes: captureError writes the record to the server log (stderr) with all four fields. The alert webhook and
// Sentry get that reporter's existing allowlist only: the error type (ScanFailedError) and `where`, which names the
// code (scan-failed:<code>), so an alert says which failure it is; they are limited to one alert per code per window
// (lib/ops/errors.ts throttled). The job id, attempt and class stay in the server log, as `ref` does for a crash.
//
// Which endings report. Every 'failed' ending the scan code can write, and why:
//   REPORT (a fault: something that should have worked did not, or money may be unaccounted for)
//     provider_rate_limited            the provider answered 429
//     provider_rejected                the provider rejected the request (a documented 4xx)
//     key_rejected                     the provider rejected the key (401/403): scans on that key cannot run
//     key_unreadable                   the saved key could not be decrypted (master key or stored data is wrong)
//     scan_timeout                     the scan ran past its time limit
//     timeout                          the reaper ended a scan whose last attempt stopped renewing its claim
//     stalled                          a live attempt made no progress for STALLED_RUNNING_S and ended its own scan (#2706); reported
//                                      also when it kept leads and ended 'done', since nothing else would say it got stuck
//     accounting_failed                a paid call answered and its cost could not be saved
//     accounting_uncertain             a paid call may have been billed and has no settled cost
//     source_error                     a lead source failed and no source ran clean
//     feedback_unreadable              the workspace’s saved exclusions could not be checked
//     discovery_save_failed            discovery settled but its contact details could not be saved
//     research_interrupted             the research service stopped answering before all companies were checked
//     native_search_estimate_exceeded  the provider's search cost passed dazl's own estimate
//     native_search_provider_limit     the provider broke the limit dazl set on the call
//     native_search_accounting_pending search accounting from an earlier call was still unsettled
//     spend_accounting_unavailable     the spend ledger could not reserve or settle (busy, unavailable, invalid)
//     spend_count_failed               the token count needed to price a call failed
//     spend_config_invalid             a cap, price or account limit is missing or malformed (operator setting)
//     model_unpriced                   the model has no price, so no call may be made (operator setting)
//     spend_refused                    a spend refusal with a reason this code does not know
//     ownership_lost                   the attempt lost its job row and still wrote the ending (should not happen)
//     unlisted                         any error text that is not one of the codes here
//   DO NOT REPORT (expected: the product worked as designed, or the person can act on it themselves)
//     no_candidates                    the search ran and nothing was extracted
//     no_discovery                     the sources ran clean and found nothing
//     no_lead_source                   a first play where no lead source was switched on: nothing ran
//     search_allowance_reached         the day's search allowance was used up before any request (a limit, not a fault)
//     unbounded_fallback_hold          nothing found and the unpriceable fallback was held back by design
//     budget_stopped                   a spending limit stopped it: the run's budget, the account's, or a free scan's
//     cancelled                        the person stopped it
//     no_api_key, claude_key_required  the workspace has no usable key: refused before anything ran
//     trial_unavailable                free scans are not available for this job: refused before anything ran
//     discovery_disabled, qa_provider_disabled, invalid_target_review   refused before anything ran
//     crashed                          already reported by the crash path (lib/scan/crash.ts): not reported twice
//     staging_check_interrupted        a staging test row, not a customer scan
//   A retry (the job goes back to 'pending') is not an ending and reports nothing; the attempt that finally fails does.
//
// Reported: every ending the runner itself writes (runner.ts finish(), the one fenced writer), and the endings written
// by SQL outside the runner (GetFoolish/dazl-qa#32): the stale-scan reapers ('timeout', 'accounting_uncertain' in
// lib/scan/store.ts, store-db.ts, queue-runner.ts, lib/queue/scan-claimer.ts, lib/db/leads-read-pg.ts) and the shutdown
// hand-back in runner.ts. Those statements return the rows they changed (RETURNING) and hand them to
// reportReapedScans below, so only the process whose statement ended the scan reports it. A scan they put back to
// 'pending' is not an ending. The shutdown hand-back runs while the process exits: its record reaches the server log,
// but an alert request started at that moment may not leave the box before the process is gone.
//
// Once per job and attempt: an ending is written only by the statement that still finds the row 'running' under that
// attempt, which can happen once; the set below also refuses a second report for the same job and attempt in this
// process.
import { captureError } from '../ops/errors.ts'
import { ProviderError } from '../llm/provider.ts'
import { classifyProviderFailure } from '../llm/provider-refusal.ts'

export const FAULT_SCAN_ENDINGS: ReadonlySet<string> = new Set([
  'provider_rate_limited', 'provider_rejected', 'key_rejected', 'key_unreadable', 'scan_timeout', 'timeout', 'stalled', 'accounting_failed',
  'accounting_uncertain', 'source_error', 'feedback_unreadable', 'research_interrupted', 'discovery_save_failed', 'native_search_estimate_exceeded', 'native_search_provider_limit', 'native_search_accounting_pending',
  'spend_accounting_unavailable', 'spend_count_failed', 'spend_config_invalid', 'model_unpriced', 'spend_refused', 'ownership_lost', 'unlisted',
])
export const EXPECTED_SCAN_ENDINGS: ReadonlySet<string> = new Set([
  'no_candidates', 'no_discovery', 'no_lead_source', 'search_allowance_reached', 'unbounded_fallback_hold', 'budget_stopped', 'cancelled',
  'no_api_key', 'claude_key_required', 'trial_unavailable', 'discovery_disabled', 'qa_provider_disabled', 'invalid_target_review',
  'crashed', 'staging_check_interrupted',
])

export type ProviderErrorClass = 'auth' | 'rate_limited' | 'rejected' | 'uncertain' | 'not_charged' | 'none'
// provider_status / provider_error_type (GetFoolish/dazl-qa#48): the HTTP status the provider answered with and its error type word, when
// the error that ended the scan carries them (lib/llm/provider-refusal.ts). The 2026-12-08 failures could not be told apart from the log:
// it said only 'uncertain'. Absent when the provider gave no answer (a timeout, a dropped connection) or no provider error ended the scan.
export interface ScanFailureEvent { code: string; job: string; attempt: number; provider_error: ProviderErrorClass; provider_status?: number; provider_error_type?: string }

// The class of the provider error behind the ending: read from the error that ended the scan when it is a provider
// error, else from the code (many stages turn the provider's answer into a later refusal, so the code is what is left).
// 'none' means no provider error ended it. Only the class is read: never the error's message.
export function providerErrorClass(code: string, cause: unknown): ProviderErrorClass {
  if (cause instanceof ProviderError) {
    if (cause.kind === 'auth') return 'auth'
    if (cause.status === 429) return 'rate_limited'
    return cause.charge === 'rejected' ? 'rejected' : cause.charge === 'none' ? 'not_charged' : 'uncertain'
  }
  switch (code) {
    case 'key_rejected': return 'auth'
    case 'provider_rate_limited': return 'rate_limited'
    case 'provider_rejected': case 'native_search_provider_limit': return 'rejected'
    case 'accounting_uncertain': return 'uncertain'
    default: return 'none'
  }
}

export class ScanFailedError extends Error {
  constructor(e: ScanFailureEvent) { super(`scan ended failed: ${e.code.replace(/_/g, ' ')} (attempt ${e.attempt}, provider error: ${e.provider_error.replace(/_/g, ' ')})`); this.name = 'ScanFailedError' }
}

// The real reporter. `where` is cut to a length the reporter's scrub leaves alone (it replaces any run of 32 or more
// word characters); the exact code is in the record's `scan` field.
const send = (e: ScanFailureEvent): void => {
  captureError(new ScanFailedError(e), { source: 'worker', where: `scan-failed:${e.code.slice(0, 31)}`, ref: e.job, scan: { code: e.code, attempt: e.attempt, provider_error: e.provider_error, ...(e.provider_status !== undefined ? { provider_status: e.provider_status } : {}), ...(e.provider_error_type !== undefined ? { provider_error_type: e.provider_error_type } : {}) } })
}
let reporter: (e: ScanFailureEvent) => void = send
// Tests replace the reporter; returns a restore function.
export function setScanFailureReporter(f: (e: ScanFailureEvent) => void): () => void {
  const prev = reporter
  reporter = f
  return () => { reporter = prev }
}

const MAX_REMEMBERED = 5000
const reported = new Set<string>()
let sent = 0
export const resetScanFailureReports = (): void => { reported.clear(); sent = 0 }
export const scanFailureReports = (): number => sent

// Called when a scan's 'failed' ending has been written. Returns whether an event was handed to the reporter. Never
// throws and never changes the scan: a reporter that fails is ignored.
export function reportScanFailure(job: { id: string; attempts: number }, error: string, cause: unknown): boolean {
  try {
    if (EXPECTED_SCAN_ENDINGS.has(error)) return false
    // A search that stopped at its own spending limit is the limit working, not a fault: the person is told on the page, nobody is paged.
    if (error === 'spend_refused' && (cause as { reason?: unknown } | null)?.reason === 'scan_spend_cap') return false
    const key = `${job.id}:${job.attempts}`
    if (reported.has(key)) return false
    reported.add(key)
    if (reported.size > MAX_REMEMBERED) reported.delete(reported.values().next().value!)
    const code = FAULT_SCAN_ENDINGS.has(error) ? error : 'unlisted'
    sent++
    const answer = classifyProviderFailure(cause)
    reporter({ code, job: job.id, attempt: job.attempts, provider_error: providerErrorClass(code, cause),
      ...(answer.status !== null ? { provider_status: answer.status } : {}), ...(answer.errorType !== null ? { provider_error_type: answer.errorType } : {}) })
    return true
  } catch { return true }
}

// The rows a reaper's UPDATE ... RETURNING id, attempts, status, error changed: each one it ended 'failed' is reported
// as the runner reports its own endings; a row it put back to 'pending' is not. No cause: the attempt died without one.
export function reportReapedScans(rows: readonly { id: string; attempts: number | string; status: string; error: string | null }[]): void {
  for (const r of rows) if (r.status === 'failed' && r.error) reportScanFailure({ id: r.id, attempts: Number(r.attempts) }, r.error, null)
}
