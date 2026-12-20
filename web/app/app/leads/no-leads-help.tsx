'use client'
import type { ScanOutcome } from '../../../lib/scan/scan-outcome.ts'
import { NEW_SEARCH_LABEL, SEARCH_FORM_HREF } from '../../../lib/search-entry.ts'

// #1726 (UI part, owner Fo): a finished scan with zero leads ended at the bare line
// "The scan finished with no leads." (prod 77e8b23, 25 Nov: "residential roofing, Calgary",
// ~50s at $0.23, 0 found / 0 checked / 0 dropped), with no reason and no next step. This
// block renders the scan outcome's own plain reason (lib/scan/scan-outcome.ts, read-only)
// and 1-2 next steps, so a zero-lead screen never shows just the bare line. Nothing is
// invented: the reason is the outcome's recorded label and detail, the actions are the
// outcome's own next step, else the link to the home page's search form. No hardcoded
// companies, cities or industries.

export interface NoLeadsHelpAction { text: string; href: string }
export type NoLeadsOutcome = Pick<ScanOutcome, 'kind' | 'label' | 'detail' | 'next'> & Pick<Partial<ScanOutcome>, 'not_counted'>

export function noLeadsHelp(outcome: NoLeadsOutcome): { reason: string; actions: NoLeadsHelpAction[] } {
  const reason = outcome.detail ? `${outcome.label}. ${outcome.detail}` : `${outcome.label}.`
  const actions: NoLeadsHelpAction[] = []
  if (outcome.next) actions.push({ text: outcome.next.text, href: outcome.next.href })
  // A search is typed on the home page's form only (GetFoolish/dazl-qa#6): with nothing else to do, that form is the way on.
  if (actions.length === 0) actions.push({ text: NEW_SEARCH_LABEL, href: SEARCH_FORM_HREF })
  return { reason, actions: actions.slice(0, 2) }
}

export function NoLeadsHelp({ outcome }: { outcome: NoLeadsOutcome }) {
  const h = noLeadsHelp(outcome)
  return (
    <div className="p-10 text-center text-sm" data-testid="no-leads-help">
      <p className="text-gray-500">{h.reason}</p>
      {outcome.not_counted && <p className="text-gray-500 mt-1" data-testid="search-not-counted">{outcome.not_counted}</p>}
      <div className="flex flex-wrap items-center justify-center gap-2 mt-3">
        {h.actions.map(a => <a key={a.href} className="btn-ghost btn-sm" href={a.href}>{a.text}</a>)}
      </div>
    </div>
  )
}
