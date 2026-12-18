import type { LookalikeFit } from '@/lib/scan/lookalike-discovery'
export type { LookalikeFit }

function label(fit: LookalikeFit) {
  return Math.round(fit.fit * 100) + '% fit to your supplied customers'
}

// The table stays one line. Keep a matched trait in view, with the full
// comparison in the evidence section when the lead is open.
export function LookalikeInline({ fit }: { fit?: LookalikeFit | null }) {
  if (!fit) return null
  const traits = fit.traits?.map(t => t.value).join(', ') || fit.reasons[0] || 'No shared traits'
  return <span data-testid="lookalike-inline" className="mr-1 inline-block max-w-[70%] truncate align-middle font-medium text-xs" title={[label(fit), fit.label, ...fit.reasons].join('\n')}>
    {Math.round(fit.fit * 100)}% fit · {traits}{' · '}
  </span>
}

export function LookalikeReasons({ fit }: { fit?: LookalikeFit | null }) {
  if (!fit) return null
  return <div data-testid="lookalike-fit" className="my-2 text-xs text-[var(--ink-2)] [overflow-wrap:anywhere]">
    <p className="font-semibold text-[var(--ink)]">{label(fit)}</p>
    <p>{fit.readiness === 'lookalike_with_event' ? 'A current event was verified separately.' : 'No verified current intent.'}</p>
    {fit.reasons.length > 0 ? <>
      <p className="mt-1">Shared traits found in this lead’s evidence</p>
      <ul className="space-y-1 list-disc pl-4">
        {fit.traits?.length ? fit.traits.map((trait, i) => <li key={i}>
          <strong>{trait.value}</strong> · {trait.support} of {fit.customers} customers · {trait.lift}× as common as in your comparison group
        </li>) : fit.reasons.map(reason => <li key={reason}>{reason}</li>)}
      </ul>
    </> : <p>No shared traits found in this lead’s evidence.</p>}
  </div>
}

// Never show internal drop codes. Counts describe candidates, not unique accounts.
export function LookalikeExclusions({ reasons }: { reasons?: Record<string, number> }) {
  if (!reasons) return null
  const lines: string[] = []
  const count = (n: number, singular: string, plural: string) => {
    if (Number.isInteger(n) && n > 0) lines.push(n + ' ' + (n === 1 ? singular : plural))
  }
  count(reasons.lookalike_supplied_customer, 'matched a customer you supplied', 'matched customers you supplied')
  count(reasons.lookalike_supplied_competitor, 'matched a competitor you supplied', 'matched competitors you supplied')
  count(reasons.lookalike_supplied_negative, 'matched an account you marked as a poor fit', 'matched accounts you marked as poor fits')
  count(reasons.lookalike_unreadable, 'couldn’t be checked against your list', 'couldn’t be checked against your list')
  return lines.length ? <p className="text-xs text-[var(--ink-2)] mb-3" data-testid="lookalike-exclusions">
    <strong>Excluded from results</strong> · {lines.join(' · ')}
  </p> : null
}
