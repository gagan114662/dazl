// #1592: a company event (a funding round, an expansion or new location, a launch, a contract won) as a lead with its own kind, the
// event's own day and a plain why-now line. Guidance for the discovery loop, given only when the request itself asks for a company
// event: any other request is asked exactly as before. No code here decides whether a lead is kept, and nothing names a company, a
// place, a trade or a job title.
import { compileTargeting, planConditions } from '../scan/targeting.ts'

// Whether the request (or a signal the person reviewed for it) asks for companies with a funding round or another company event. Read
// by the targeting compiler, the same reading the plan shown to the person uses; an event the request rules out does not count.
export function requestAsksForCompanyEvent(query: string | null | undefined, reviewedSignals?: readonly string[] | null): boolean {
  return [query ?? '', ...(reviewedSignals ?? [])].some(text => planConditions(compileTargeting(text).root).some(c => (c.cond.kind === 'funding' || c.cond.kind === 'event') && !c.negated))
}

// The kind sentence is for records that carry event_kind; the discovery loop's. The research turn defines the field itself.
const EVENT_KIND_RULE = `set event_kind to "funding", "expansion", "launch" or "contract", or to "other" for any other dated company event; leave it null for hiring and for a sign that is not an event. `
const EVENT_DAY_RULE = `signal_date is then the day the event itself happened or was announced: when a page published now reports an event from another time, give the event's own day if the page prints it and null if it does not, never the page's publication day. In why, say in one plain line why this event creates a need now for what the seller sells. For the person, prefer the person who owns what the event created. A company that only shares the name (another place, another industry, another owner) is a different company: its event is not proof, so leave it out.`

export function companyEventPlan(): string {
  return `- When the sign is a company event (a funding round, an expansion or new location, a product or market launch, a contract won), ${EVENT_KIND_RULE}${EVENT_DAY_RULE} When the event is funding and the quoted sentence states the amount, include the amount exactly as printed in the signal; never infer or calculate an amount.`
}

// The same rule for a prompt that defines event_kind itself (lib/search/buyer-research-agent.ts).
export function companyEventDayPlan(): string {
  return `- When the sign is a company event (a funding round, an expansion or new location, a product or market launch, a contract won), ${EVENT_DAY_RULE}`
}
