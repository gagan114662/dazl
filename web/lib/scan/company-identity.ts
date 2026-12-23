import { getDomain } from 'tldts'

// Hosts that carry many organisations' pages: two names found there are not thereby one organisation.
const SHARED_HOSTS=new Set(['linkedin','facebook','instagram','twitter','x','youtube','tiktok','google','yelp','eventbrite','wixsite','wix','squarespace','weebly','wordpress','blogspot','business','godaddysites','webflow','myshopify','carrd','notion','medium','substack','github','yellowpages','canada411','zoominfo','glassdoor','indeed','kijiji','tripadvisor','opentable','weddingwire','theknot','booking','expedia'])

/** Identity only. An evidence URL or a feed's stated site never proves website ownership or a contact. */
export function accountHost(value: string | null | undefined): string | null {
  const v = value?.trim()
  if (!v) return null
  try {
    const url = new URL(/^[a-z]+:\/\//i.test(v) ? v : 'https://' + v)
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null
    const host = url.hostname.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
    if (/(?:^|\.)(?:greenhouse\.io|lever\.co|ashbyhq\.com|workable\.com|smartrecruiters\.com|myworkdayjobs\.com|weworkremotely\.com)$/.test(host)) return null
    const labels = host.split('.')
    if (host.length > 253 || labels.length < 2 || /^\d+$/.test(labels.at(-1)!)) return null
    if (labels.some(l => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l) || SHARED_HOSTS.has(l))) return null
    return host
  } catch { return null }
}

// Use the registrable site for identity only; contact proof still uses the precise host it was published on.
export function accountSite(value: string | null | undefined): string | null {
  const host = accountHost(value)
  return host && (getDomain(host, { allowPrivateDomains: true }) ?? host)
}

export const AMBIGUOUS_COMPANY = 'Several companies share this name. Check the company website.'

// Record all observed names before resolving name-only rows. If a second site arrives, an earlier
// name-only lead must not bridge two businesses or silently assign its Ready verdict to either one.
export class CompanyIdentities {
  private sites = new Map<string, string | null>()
  // #1181: thousands of rows repeat a few domains; parse each once per request.
  private accounts = new Map<string | null | undefined, string | null>()

  observe(nameKey: string, domain: string | null | undefined, id: string): string {
    let account = this.accounts.get(domain)
    if (account === undefined) this.accounts.set(domain, account = accountSite(domain))
    const name = 'n:' + nameKey
    if (!account) return nameKey ? name : 'id:' + id
    const site = 'd:' + account
    if (nameKey) {
      const prior = this.sites.get(name)
      this.sites.set(name, prior === undefined || prior === site ? site : null)
    }
    return site
  }

  resolve(key: string): string | null {
    return this.sites.has(key) ? this.sites.get(key)! : key
  }

  // Keep the first verdict in display order unless a later lead clears all the checks.
  verdicts<T extends { ready: boolean }>(rows: Map<string, T>, hold: (row: T) => T): T[] {
    const companies = new Map<string, T>()
    for (const [key, row] of rows) {
      const identity = this.resolve(key)
      if (identity === null) companies.set(key, hold(row))
      else if (!companies.has(identity) || (row.ready && !companies.get(identity)!.ready)) companies.set(identity, row)
    }
    return [...companies.values()]
  }
}
