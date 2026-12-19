// #1589: hiring is a sign only when the advertised role matches, and the person to contact is the one the role reports to. Guidance
// for the discovery loop and its contact pass only: no code here decides whether a lead is kept, and nothing names a trade, a place
// or a job title. The role comes from the request, or from what the seller sells.
export function hiringRolePlan(): string {
  return `- A job posting is a sign only when the role it advertises matches. When the request names the role, only that role counts. When it does not and you are told what the seller sells, the role counts only if the work the posting describes is work the seller's offer does, supports or replaces: read the posting for that work. A company hiring for any other role is hiring, not a sign that it needs what the seller sells: leave it out. In why, say which role is advertised and how it ties to what the seller sells, using only what the posting says.`
}

export const HIRING_CONTACT_RULE = `- When the sign is a job posting, the person to contact is the person the advertised role reports to or who leads the team it joins, when a page names them. The recruiter or the hiring or HR contact who handles the vacancy is not that person, unless the seller sells to the people who do the hiring.`
