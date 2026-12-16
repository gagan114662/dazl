// The lead card's "Research rationale" line (#1201 rule 3 is rendered here: the why text names a model signal used for matching but not
// required). Written without JSX so the node test runner renders this exact component with react-dom/server.
import { createElement as h } from 'react'
import { plainResearchText } from './plain-research-text.ts'
export function ResearchRationale({ why }: { why: string | null | undefined }) {
  const reason = plainResearchText(why)
  return reason ? h('div', { className: 'text-xs text-[var(--ink-2)] mt-1' }, 'Reason: ', reason) : null
}
