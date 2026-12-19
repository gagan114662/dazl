// #1590: a person newly in a role is a sign only when that role buys what the seller sells, on a page that names the person and
// the role and dates the appointment; and that person is the one to contact. Guidance for the discovery loop and its contact pass,
// given only when the request itself asks for a completed hire or appointment: any other request is asked exactly as before. No code
// here decides whether a lead is kept, and nothing names a trade, a place or a job title. The role comes from the request, or from
// what the seller sells. Each sentence is written once, here, and both passes use it.
import { compileTargeting, planConditions } from '../scan/targeting.ts'

// Whether the request (or a signal the person reviewed for it) asks for companies where someone has taken up a role. Read by the
// targeting compiler, the same reading the plan shown to the person uses: an open role, or "has not appointed", is not one.
export function requestAsksForNewLeader(query: string | null | undefined, reviewedSignals?: readonly string[] | null): boolean {
  return [query ?? '', ...(reviewedSignals ?? [])].some(text => planConditions(compileTargeting(text).root).some(c => c.cond.kind === 'hire_made' && !c.negated))
}

export const NEW_LEADER_SIGN_RULE = `- A person newly in a role (a new hire, a promotion, an appointment) is a sign only when that role is the one that buys what the seller sells. When the request names the role, only that role counts. When it does not and you are told what the seller sells, the role counts only if the page shows it is responsible for the work the seller's offer does, supports or replaces. A new person in any other role is not a sign: leave the company out. The proof page must state the appointment and the new role; evidence_quote is that sentence. signal_date is the announcement date or the start date that page prints. Text that only says how long someone has been in a role is not a date: find a dated page about the appointment, or set signal_date to null. In why, say which role was taken up and how that role is responsible for what the seller sells, using only what the page says.`

export const NEW_LEADER_CONTACT_RULE = `- When the sign is a person newly in a role, that person is the person to contact: give their name and new role as a page prints them, with that page as person_source_url. When no page names that person, leave the person fields null: never guess a name, and do not put another person at the company in their place.`

// The two lines the discovery loop reads, in order.
export function newLeaderPlan(): string {
  return `${NEW_LEADER_SIGN_RULE}\n${NEW_LEADER_CONTACT_RULE}`
}

// Each pass's instructions with the guidance placed before the line it belongs with. With asks false the text is returned untouched.
const placeBefore = (system: string, anchor: string, lines: string): string => {
  const at = system.indexOf(anchor)
  return at < 0 ? `${system}\n${lines}` : `${system.slice(0, at)}${lines}\n${system.slice(at)}`
}
export const withNewLeaderPlan = (system: string, asks: boolean): string => asks ? placeBefore(system, '- Then find the person the seller should contact', newLeaderPlan()) : system
export const withNewLeaderContact = (system: string, asks: boolean): string => asks ? placeBefore(system, '\nReply with ONLY a JSON object', NEW_LEADER_CONTACT_RULE) : system
