'use client'
import { FREE_LOOKUP, LOOKUP_ACTION, missingFieldOffers, type OfferLead, type RerunField } from '../../../lib/discover/missing-field.ts'

// #1402: one missing field of a saved lead, looked up again without a new search. A button for each field the company's own
// website can answer, with what it costs said beside it before anything runs (lib/discover/missing-field.ts decides both, and the
// server runs exactly that: POST /api/leads/[lead]/missing-field). The answer is shown by the card's own status line.
export default function MissingFieldLookups({ lead, pending, lookUp }: { lead: OfferLead & { id: string }; pending: boolean; lookUp: (leadId: string, field: RerunField) => void }) {
  const offers = missingFieldOffers(lead).filter(o => o.missing && o.lookup === 'free')
  if (offers.length === 0) return null
  return (
    <div className="mt-2 text-xs text-[var(--ink-2)] break-words" role="group" aria-label="Look up a missing field" data-testid="lead-missing-fields">
      <div className="flex flex-wrap items-center gap-2">
        {offers.map(o => (
          <button key={o.field} type="button" disabled={pending} className="btn-ghost btn-sm min-h-11" onClick={() => lookUp(lead.id, o.field)} data-testid={`lead-field-lookup-${o.field}`}>
            {LOOKUP_ACTION[o.field]}
          </button>
        ))}
      </div>
      <p className="mt-1" data-testid="lead-field-lookup-cost">{FREE_LOOKUP}</p>
    </div>
  )
}
