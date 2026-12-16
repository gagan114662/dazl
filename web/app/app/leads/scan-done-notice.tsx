'use client'
import type { DoneNotice } from '../../../lib/scan/done-notice.ts'

// What a finished scan says about itself, as the two pieces every screen mounts (GetFoolish/dazl-qa#14, #27). They live in
// this file, with relative imports only, so the tests render exactly what the page renders (test/helpers/
// scan-done-notice-runtime.mts), instead of reading the page's source text.

// The notice above an OPEN scan's leads (Leads, and the first-run screen): a free scan's spending stop, or a result that
// is partial and why (lib/scan/done-notice.ts decides which, from the scan's status). Nothing when there is no notice.
export function ScanDoneNotice({ notice }: { notice: DoneNotice | null | undefined }) {
  if (!notice) return null
  return (
    <div className="card p-4 mb-4 text-sm text-left" role="status" data-testid={notice.kind === 'partial' ? 'partial-result' : 'trial-stop'}>
      <span className="font-semibold">{notice.label}</span>
      {notice.detail && <p className="text-[var(--ink-2)] mt-1">{notice.detail}</p>}
    </div>
  )
}

// The same fact where a scan is one row among others (a past scan's card, a Campaigns card, a campaign's page, Home): one
// visible line with the cause (lib/scan/scan-outcome.ts ScanOutcome.partial), never only a tooltip. Nothing when the
// result is not partial.
export function PartialMark({ cause, className }: { cause: string | null | undefined; className?: string }) {
  if (!cause) return null
  return <p className={`text-xs text-[var(--ink-2)] ${className ?? 'mt-1'}`} role="note" data-testid="partial-mark"><span className="font-semibold text-[var(--ink)]">Partial result.</span> {cause}</p>
}
