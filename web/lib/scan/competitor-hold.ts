// #1043: the competitors a workspace saved on "Your business" never come back as its leads.
// The active search asks the model which companies sell the same thing, but it never read the saved list, so a
// competitor the person named themselves could still be saved as a lead when the model judged it a buyer.
// A match is the saved name itself or its website: never a part of a longer name, so a saved "Apollo" does not
// hide "Apollo Dental Group".
const SUFFIX = /\b(incorporated|inc|llc|ltd|limited|corp|corporation|co|company|gmbh|plc|pty|sas|bv|ab|oy)\b\.?/g
const name = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(SUFFIX, ' ').replace(/[^a-z0-9]+/g, ' ').trim()
const host = (s: string) => s.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0]
const isHost = (s: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)

export function savedCompetitor(competitors: readonly string[], lead: { company: string; company_domain?: string | null }): string | null {
  const company = name(lead.company)
  const domain = host(lead.company_domain ?? '')
  for (const raw of competitors) {
    const h = host(raw)
    if (isHost(h)) {
      if (domain && (domain === h || domain.endsWith(`.${h}`))) return raw
      // "apollo.io" saved as a name also names the company Apollo.io
      if (company && company === name(raw)) return raw
      continue
    }
    const n = name(raw)
    if (n.length < 2) continue
    if (company && company === n) return raw
    // the saved name is the site's own first label: "Gojiberry" and gojiberry.ai
    if (domain && isHost(domain) && n.replace(/ /g, '') === domain.split('.')[0]) return raw
  }
  return null
}
