// #1043: the competitors a workspace saved on "Your business" never come back as its leads.
// The active search asks the model which companies sell the same thing, but it never read the saved list, so a
// competitor the person named themselves could still be saved as a lead when the model judged it a buyer.
// A match is the saved name itself or its website: never a part of a longer name, and never a site that only shares a label.
// A legal form is dropped only where it ends the name and something is left before it.
const SUFFIX = /\s(?:incorporated|inc|llc|ltd|limited|corp|corporation|co|company|gmbh|plc|pty|sas|bv|ab|oy)$/
const name = (s: string) => {
  const n = s.toLowerCase().normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  return n.replace(SUFFIX, '').trim() || n
}
const host = (s: string) => s.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0]
// A website has a label of three or more characters before its ending, so a bare ending ("co.uk") is not one.
const isHost = (s: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s.split('.')[0].length >= 3 && !/^(com?|net|org|gov|edu|ac)$/.test(s.split('.')[0])

export function savedCompetitor(competitors: readonly string[], lead: { company: string; company_domain?: string | null }): string | null {
  const company = name(lead.company)
  const domain = host(lead.company_domain ?? '')
  for (const raw of competitors) {
    const h = host(raw)
    if (isHost(h)) {
      if (domain && (domain === h || domain.endsWith(`.${h}`))) return raw
      // the saved site written as a name ("example.io" for the company Example.io)
      if (company && company === name(h)) return raw
      // a lead with no website of its own can only be told by its name: the saved site's own label
      if (!domain && company && company === name(h.split('.')[0])) return raw
      continue
    }
    const n = name(raw)
    // one letter or digit matches nothing; a name in a script without spaces can be a single character pair
    if ([...n].length < 2) continue
    if (company && company === n) return raw
    // a longer legal name on the competitor's own site: the name begins with the saved name AND the site's first label is it
    if (domain && company.startsWith(`${n} `) && n.replace(/ /g, '') === domain.split('.')[0]) return raw
  }
  return null
}
