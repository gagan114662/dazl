// #1517: the one recorded cost of a scan job, read the same way by its page (status cost line and outcome), the Leads history
// list and the campaign record.
//
// A job row carries two spend columns over the same paid calls:
//   - spend_cap_reserved_usd: the per-scan cap ledger (spend-cap.ts). Every paid provider transport (model completions,
//     TinyFish, page renders, Apollo, PDL) reserves its worst case here before the request and settles it to the
//     charge after, including zero for verified subscription answers. An unknown charge keeps the hold ('kept'). It
//     is the running total of the per-call ledger, scan_spend_calls: the truth.
//   - spend_reserved_usd: the run-budget guard (runner.ts jobGuard), which wraps the model calls (and a free trial's TinyFish
//     charges at the trial's prices). It is a limit's running total, not a cost: a trial's guard never settles down from the
//     worst case, and an unknown-cost call exhausts it to the full limit.
// Adding them counted every guarded call twice (#1517). A verified subscription receipt makes the cash ledger authoritative
// for model spend even at zero. Add only TinyFish debits the trial booking prices separately from the cash ledger.
// Without a receipt, preserve the original run-guard fallback.

export const SUBSCRIPTION_MODEL_REASON = 'subscription-model:'
export const DISCOVERY_MODEL_REASON = SUBSCRIPTION_MODEL_REASON + 'discovery:'
// NULL means no verified receipt. Zero is a verified receipt without a separately priced trial step.
export const SUBSCRIPTION_TRIAL_DEBIT_SQL = `CASE WHEN EXISTS (
  SELECT 1 FROM scan_spend_calls c WHERE c.user_id = j.user_id AND c.scan_job_id = j.id
    AND c.kind = 'llm.anthropic' AND c.status = 'settled' AND c.actual_usd = 0
    AND c.reason LIKE '${SUBSCRIPTION_MODEL_REASON}%'
) THEN CASE WHEN j.funded_by = 'trial' THEN COALESCE((
  SELECT MAX(r.spent_usd) FROM trial_reservations r WHERE r.tenant_id = j.user_id AND r.job_id = j.id AND r.kind = 'scan'
), 0) ELSE 0 END END`
const amount = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(v) ? Number(v) : NaN   // decimal forms only (never 0x..)
  return Number.isFinite(n) && n >= 0 ? n : null
}

// Values as stored (Postgres returns numeric columns as strings). An empty column is 0. A column that holds something other
// than an amount makes the cost unknown (null): it never reads as $0, so it never becomes "Nothing was charged".
export function recordedJobCostUsd(runReservedUsd: unknown, capReservedUsd: unknown, subscriptionTrialDebit: unknown = null): number | null {
  const run = runReservedUsd == null ? 0 : amount(runReservedUsd)
  const cap = capReservedUsd == null ? 0 : amount(capReservedUsd)
  if (run === null || cap === null) return null
  if (subscriptionTrialDebit == null) return cap > 0 ? cap : run
  const debit = amount(subscriptionTrialDebit)
  return debit === null ? null : amount(cap + debit)
}
