// The one notice the results page shows above a FINISHED scan's leads, read from the scan's own status (lib/scan/status-read-service.ts).
//   trial_stop: a free scan that stopped at its spending limit, in the words of its recorded outcome.
//   partial:    a scan that kept leads but did not do everything it set out to do (a source answered in part, or the discovery run
//               was cut short: lib/scan/progress.ts). The recorded outcome carries the cause after "Partial: ".
// A scan with no leads is described by the page's zero-result reason instead, and a scan that is not finished shows none.
// Anything unreadable is no notice, never a guess.
import { customerText } from '../customer-text.ts'

export interface DoneNotice { kind: 'trial_stop' | 'partial'; label: string; detail: string | null }

const PARTIAL = /Partial: [\s\S]*$/

export function doneNotice(s: unknown): DoneNotice | null {
  if (!s || typeof s !== 'object') return null
  const scan = s as { status?: unknown; error?: unknown; lead_count?: unknown; outcome?: unknown }
  if (scan.status !== 'done') return null
  const outcome = scan.outcome && typeof scan.outcome === 'object' ? scan.outcome as { label?: unknown; detail?: unknown } : null
  if (!outcome) return null
  const detail = typeof outcome.detail === 'string' ? outcome.detail : null
  if (scan.error === 'trial_budget_reached') return typeof outcome.label === 'string' ? { kind: 'trial_stop', label: customerText(outcome.label), detail: detail === null ? null : customerText(detail) } : null
  const partial = detail ? PARTIAL.exec(detail)?.[0] ?? null : null
  if (!partial || typeof scan.lead_count !== 'number' || scan.lead_count <= 0) return null
  // through customerText: an outcome computed before the wording rule (a cached or stored payload) still names its steps by id
  return { kind: 'partial', label: 'This result is partial', detail: customerText(partial.slice('Partial: '.length)) }
}
