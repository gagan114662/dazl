import { discoverState, isDiscoverLead, type DiscoverStateLead } from '../../../lib/discover/card.ts'
import { heldReason, type PreviewLead } from '../../../lib/journey.ts'

// LinkedIn and public-post replies remain separate ways to contact a lead, not part of Ready.
export interface ReadyRoutes { ready: number; email: number; linkedin: number; request: number }

export function readyRoutes(leads: readonly (DiscoverStateLead | PreviewLead)[]): ReadyRoutes {
  const n: ReadyRoutes = { ready: 0, email: 0, linkedin: 0, request: 0 }
  for (const lead of leads) {
    if (lead.quarantined_at) continue
    const state = isDiscoverLead(lead) ? discoverState(lead) : 'contact' in lead && heldReason(lead) === null ? 'ready_email' : null
    if (state === 'ready_email') n.email++
    else if (state === 'ready_linkedin') n.linkedin++
    else if (state === 'ready_request') n.request++
  }
  n.ready = n.email
  return n
}

export function readyRoutesLine(n: ReadyRoutes): string | null {
  const manual = [n.linkedin ? `${n.linkedin} on LinkedIn` : '', n.request ? `${n.request} to answer on their public post` : ''].filter(Boolean)
  return manual.length ? `Not counted above: ${manual.join(' · ')}` : null
}
