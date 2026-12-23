// #1589: hiring is a sign only when the advertised role matches, and the person to contact is the one the role reports to. Guidance
// for the discovery loop and its contact pass, given only when the request itself asks for hiring: any other request is asked exactly
// as before. No code here decides whether a lead is kept, and nothing names a trade, a place or a job title. The role comes from the
// request, or from what the seller sells.
import { compileTargeting, planConditions } from '../scan/targeting.ts'

// Whether the request (or a signal the person reviewed for it) asks for companies with an open role. Read by the targeting compiler,
// the same reading the plan shown to the person uses: a hire already made, a growing team or "not hiring" is not an open role.
export function requestAsksForHiring(query: string | null | undefined, reviewedSignals?: readonly string[] | null): boolean {
  return [query ?? '', ...(reviewedSignals ?? [])].some(text => planConditions(compileTargeting(text).root).some(c => c.cond.kind === 'hiring' && !c.negated))
}

export function hiringRolePlan(): string {
  return `- A job posting is a sign only when the role it advertises matches. When the request names the role, only that role counts. When it does not and you are told what the seller sells, the role counts only if the work the posting describes is work the seller's offer does, supports or replaces: read the posting for that work. A company hiring for any other role is hiring, not a sign that it needs what the seller sells: leave it out. In why, say which role is advertised and how it ties to what the seller sells, using only what the posting says. Include the work gap stated in the posting; if it states no gap, say so rather than invent one.`
}

// What the posting itself says about the work, asked beside its quote. lib/discover/check.ts keeps each only when the proof page prints it.
export const HIRING_POSTING_FIELDS = `- When the sign is a job posting, give two more fields beside evidence_quote. stated_gap: the one sentence of the posting that states the work gap the role is there to fill (work that is missing, new, or still to be built), copied word for word, 250 characters at most, or null when the posting states none. named_tools: the tools, software or systems the posting names, each written exactly as the posting prints it, or [] when it names none. Never add a gap or a tool the posting does not print.`

export const HIRING_CONTACT_RULE = `- When the sign is a job posting, the person to contact is the one the posting says the role reports to, or who leads the team or the business the role joins. Look on the posting first, then on the company's own team or about page. The person who posted the job or handles its applications is not that person, unless the seller sells to the people who do the hiring. When no page names such a person, leave the person empty rather than guess one.`
