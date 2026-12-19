import { discoverHeat, discoverState, type DiscoverStateLead } from '../../../lib/discover/card.ts'

// The Leads page's one number and how its leads are reached. "Ready" is the badge's rule (discoverHeat): a named
// buyer with a verified work email, their own LinkedIn profile, or a public request answered on its post. The list's
// filter beside it counts something else (a published email or a company phone), so the page says which route each
// ready lead has instead of leaving "1 ready" beside "0 with a contact" (#1601).
export interface ReadyRoutes { ready: number; email: number; linkedin: number; request: number }

export function readyRoutes(leads: readonly DiscoverStateLead[]): ReadyRoutes {
  const n: ReadyRoutes = { ready: 0, email: 0, linkedin: 0, request: 0 }
  for (const lead of leads) {
    if (lead.quarantined_at || discoverHeat(lead) === null) continue
    n.ready++
    const state = discoverState(lead)
    if (state === 'ready_email') n.email++
    else if (state === 'ready_linkedin') n.linkedin++
    else n.request++
  }
  return n
}

// Only what the state says: a lead reached on LinkedIn may still have a company phone, or an address that cannot be used.
// Null when every ready lead is reached by email: the count needs no second line then.
export function readyRoutesLine(n: ReadyRoutes): string | null {
  if (!n.linkedin && !n.request) return null
  return [
    n.email ? `${n.email} by verified work email` : '',
    n.linkedin ? `${n.linkedin} reached on LinkedIn` : '',
    n.request ? `${n.request} by replying to their public post` : '',
  ].filter(Boolean).join(' · ')
}
