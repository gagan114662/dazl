// #1590: a person newly in a role is a sign only when that role buys what the seller sells, on a page that names the person and
// the role and dates the appointment; and that person is the one to contact. Guidance for the discovery loop and its contact pass
// only: no code here decides whether a lead is kept, and nothing names a trade, a place or a job title. The role comes from the
// request, or from what the seller sells. Each sentence is written once, here, and both passes use it.
export const NEW_LEADER_SIGN_RULE = `- A person newly in a role (a new hire, a promotion, an appointment) is a sign only when that role is the one that buys what the seller sells. When the request names the role, only that role counts. When it does not and you are told what the seller sells, the role counts only if the page shows it is responsible for the work the seller's offer does, supports or replaces. A new person in any other role is not a sign: leave the company out. The proof page must name the person and their new role and state the appointment; evidence_quote is that sentence. signal_date is the announcement date or the start date that page prints. Text that only says how long someone has been in a role ("4 months in role") is not a date: find a dated page about the appointment, or set signal_date to null. In why, say which role the person took up and how that role is responsible for what the seller sells, using only what the page says.`

export const NEW_LEADER_CONTACT_RULE = `- When the sign is a person newly in a role, that person is the person to contact: give their name and new role as the proof page prints them, with that page as person_source_url. Do not put another person at the company in their place.`

// The two lines the discovery loop reads, in order.
export function newLeaderPlan(): string {
  return `${NEW_LEADER_SIGN_RULE}\n${NEW_LEADER_CONTACT_RULE}`
}
