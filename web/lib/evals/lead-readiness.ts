// What each discovery lead of a search says about itself for the trace loop (AGENTS.md, "The loop": proposed -> accepted -> named
// -> reachable -> Ready), read when the run's trace is stored (capture.ts) and copied to TrajectDB as one lead.readiness row per
// accepted lead (trajectdb.ts). Codes and booleans only: never a name, an address, a number or page text.
// Ready is the product's own answer (lib/discover/state-db.ts, the same read the Leads header and campaign counts use), so the
// recorded count is the count a person sees. Read-only: nothing here changes a lead.
import type { Db } from '../db/client.ts'
import { discoverStatesForDb } from '../discover/state-db.ts'
import {
  discoverContact, discoverDateHold, discoverLikelyEmail, discoverOwnerInbox, discoverQualificationHold, discoverReady, discoverRoleUnconfirmed, discoverSources,
  discoverState, discoverWindowCause, gatekeeperTitle, stillResearching, type DiscoverState, type DiscoverStateLead,
} from '../discover/card.ts'
import { uncheckableCause } from '../lead-state.ts'
import { hasDiscoveryEventDate } from '../discover/timing.ts'
import { mailboxReadiness } from '../outreach/contact-route.ts'
import type { ReadinessReason } from './readiness-reasons.ts'

// The best way the lead can be reached, best first: the named person's own address (unless its mailbox refuses mail), an address
// worked out from the company's format (never verified), the person's LinkedIn profile, a phone number a page printed for the
// company, a shared inbox. A lead is reachable when it has any route but none.
export const ROUTES = ['own_email', 'likely_email', 'linkedin', 'office_phone', 'shared_inbox', 'none'] as const
export type Route = typeof ROUTES[number]
export interface LeadReadiness { ready: boolean; route: Route; has_date: boolean; named: boolean; reason: string | null }

type Row = NonNullable<DiscoverStateLead['enrichments']>[number]
// The state read (state-db.ts) loads only the rows a state is decided by. The route also reads these, never the state.
const ROUTE_KINDS = ['likely_email', 'company_phone', 'phone', 'contact_research']

export function readinessOf(lead: DiscoverStateLead, state: DiscoverState = discoverState(lead), now = new Date()): LeadReadiness {
  const contact = discoverContact(lead)
  const rows = lead.enrichments ?? []
  const mailbox = contact?.email ? mailboxReadiness(contact.email.address, rows.flatMap(r => r.kind === 'deliverability' && r.value ? [{ ...r, value: r.value }] : [])) : null
  const route: Route = contact?.email && !contact.companyInbox && mailbox !== 'refused' ? 'own_email'
    : discoverLikelyEmail(lead) ? 'likely_email'
    : discoverSources(lead).some(s => s.field === 'linkedin') ? 'linkedin'
    : rows.some(r => (r.kind === 'company_phone' || r.kind === 'phone') && !!r.value?.trim() && !!r.source_url) ? 'office_phone'
    : contact?.companyInbox || contact?.sharedInbox ? 'shared_inbox' : 'none'
  const ready = discoverReady(state)
  return { ready, route, has_date: hasDiscoveryEventDate(lead), named: !!contact?.person, reason: ready ? null : notReadyCode(lead, state, route, mailbox, now) }
}

// Why a lead is not Ready, as one code, in the order the card's own rules hold it (lib/discover/card.ts stateWith, discoverNotReady).
function notReadyCode(lead: DiscoverStateLead, state: DiscoverState, route: Route, mailbox: ReturnType<typeof mailboxReadiness> | null, now: Date): ReadinessReason {
  if (state === 'rejected') return 'rejected'
  if (state === 'review') return 'needs_review'
  if (state === 'ready_request') return 'public_post_reply'
  if (state === 'research') {
    if (lead.gate_held) return 'required_check'
    if (lead.public_body_held || lead.review_reason === 'public_sector_non_buyer' || lead.human_confirmed_from === 'public_sector_non_buyer') return 'public_body'
    const held = uncheckableCause(lead.human_confirmed_from) ?? uncheckableCause(lead.review_reason)
    if (held) return held
    if (discoverDateHold(lead, now)) {
      if (lead.window_held) return lead.event_missing ? 'no_event' : 'outside_window'
      return discoverWindowCause(lead, now) === 'undated' ? 'no_usable_date' : 'date_too_old'
    }
    const fit = discoverQualificationHold(lead)
    return fit === 'ungraded' ? 'fit_ungraded' : fit === 'unfit' ? 'unfit' : fit === 'no_reason' ? 'no_specific_reason' : 'research'
  }
  // no_contact or ready_linkedin: the proof holds, the contact does not.
  const contact = discoverContact(lead)
  if (discoverRoleUnconfirmed(lead)) return gatekeeperTitle(contact?.person?.title) ? 'not_the_buyer' : 'role_unconfirmed'
  if (stillResearching(lead.enrichments)) return 'still_researching'
  if (state === 'ready_linkedin') return 'linkedin_only'
  // #2704: the shared inbox beside a named owner is held by its mailbox, as an own address is
  if (contact?.email && (!contact.companyInbox || discoverOwnerInbox(lead))) return mailbox === 'refused' ? 'email_cannot_receive_mail' : mailbox === 'unconfirmed' ? 'email_unconfirmed' : 'email_not_eligible'
  // No address of their own: the best route left names the reason, as linkedin_only does.
  if (route === 'likely_email') return 'likely_email_only'
  if (route === 'office_phone') return 'office_phone_only'
  if (contact?.companyInbox || contact?.sharedInbox) return 'shared_inbox_only'
  if (contact?.otherAddress) return 'address_not_theirs'
  return contact?.person ? 'no_contact_found' : 'no_named_person'
}

// lead id -> readiness, for every discovery lead of one search of this workspace.
export async function jobReadiness(db: Db, tenantId: string, jobId: string, now = new Date()): Promise<Map<string, LeadReadiness>> {
  const extra = new Map<string, Row[]>()
  for (const r of await db.all<Row & { lead_id: string }>(`SELECT e.lead_id, e.kind, e.connector, e.value, e.label, e.source_url FROM lead_enrichments e
    JOIN leads l ON l.id = e.lead_id JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = ?
    WHERE e.tenant_id = ? AND l.scan_job_id = ? AND e.kind IN (${ROUTE_KINDS.map(() => '?').join(',')}) AND e.value != '' ORDER BY e.retrieved_at, e.id`,
  [tenantId, tenantId, jobId, ...ROUTE_KINDS])) extra.set(r.lead_id, [...(extra.get(r.lead_id) ?? []), r])
  const out = new Map<string, LeadReadiness>()
  // The state read builds each lead as every count reads it; its state is kept as it is, and the route reads the extra rows beside it.
  await discoverStatesForDb(db, tenantId, [jobId], now, lead => {
    const state = discoverState(lead)
    const id = (lead as { id: string }).id
    out.set(id, readinessOf({ ...lead, enrichments: [...(lead.enrichments ?? []), ...(extra.get(id) ?? [])] }, state, now))
    return state
  })
  return out
}
