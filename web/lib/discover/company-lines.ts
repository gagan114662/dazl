import { countryOfSite, phoneKey, toE164 } from '../outreach/phone.ts'

// A hosted customer page on a vendor's subdomain can name someone else's number.
// Limit saved phones to the company's own home, office, contact and people pages.
export function contactPageOnSite(raw: string, site: string): boolean {
  return pageOnSite(raw, site, 'contact')
}

// A CMS may redirect its root to /site/home. Only the number path admits
// this exact homepage alias, never a profile, tenant path or inbox.
export function phonePageOnSite(raw: string, site: string): boolean {
  return pageOnSite(raw, site, 'phone')
}

// Owner ruling (#2251): a page whose staff sections and footer share one mailbox makes it the company's inbox on any path of the
// site (/meet-the-team, /providers), not only on the paths above, because the footer prints it as the site's own. The page must still
// be the site itself: https, its own host, no port, sign-in, query or fragment.
export function sharedMailboxPageOnSite(raw: string, site: string): boolean {
  return pageOnSite(raw, site, 'any')
}

function pageOnSite(raw: string, site: string, paths: 'contact' | 'phone' | 'any'): boolean {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.hostname.replace(/^www\./, '') !== site.replace(/^www\./, '') ||
        u.port || u.username || u.password || u.hash || u.search) return false
    if (paths === 'any' || (paths === 'phone' && /^\/site\/home\/?$/.test(u.pathname))) return true
    return /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:(?:contact(?:-us|o|ez-nous)?|kontakt|contato|impressum|nous-contacter|about(?:-us)?|offices?|locations?|(?:our-)?team|leadership|people|staff|management)(?:\/[^/]+){0,2}\/?)?$/i.test(u.pathname)
  } catch { return false }
}

// Compare the complete dialled number. A matching suffix does not prove
// that two area codes, or country codes, identify the same line.
export function companyPhoneKey(raw: string, site: string): string {
  return phoneKey(toE164(raw, countryOfSite(site)) ?? raw)
}

// A directory may list several practices on the same domain. Resolve
// disagreement only with a unique line on this lead's exact evidence page.
export function primaryCompanyLine<T>(rows: T[], site: string, evidence: string | null | undefined, value: (row: T) => string, source: (row: T) => string): T | undefined {
  const unique = new Map<string, T>(), cited = new Map<string, T>()
  for (const row of rows) {
    const key = companyPhoneKey(value(row), site)
    if (!unique.has(key)) unique.set(key, row)
    if (source(row) === evidence && !cited.has(key)) cited.set(key, row)
  }
  if (cited.size === 1) return cited.values().next().value
  if (unique.size === 1) return unique.values().next().value
}

type PhoneFact = { connector?: string; kind: string; value?: string; source_url?: string | null }
type PhoneLead<T> = {
  quarantined_at?: number | string | null
  company_domain?: string | null
  source_url?: string | null
  enrichments?: readonly T[]
}

// Use the same source, identity and formatting checks for the API and the card.
export function companyLineRows<T extends PhoneFact>(lead: PhoneLead<T>) {
  const result: { row: T; line: { number: string; href: string; source: string } }[] = []
  if (lead.quarantined_at != null) return result
  const host = lead.company_domain?.toLowerCase().replace(/^www\./, '')
  if (!host || !lead.enrichments?.some(row => row.connector === 'sitecrawl' &&
      row.kind === 'domain_check' && row.value?.toLowerCase() === host + '|identity_checked')) return result
  for (const row of lead.enrichments ?? []) {
    if (row.connector !== 'sitecrawl' || row.kind !== 'company_phone' || !row.source_url || !row.value) continue
    if (!phonePageOnSite(row.source_url, host)) continue
    try {
      const u = new URL(row.source_url)
      const number = row.value.trim()
      if (!/^\+?[\d() .-]{8,40}$/.test(number)) continue
      const dial = toE164(number) ?? number.replace(/[^\d+]/g, '')
      if (!/^\+?\d{8,15}$/.test(dial)) continue
      const href = 'tel:' + dial
      result.push({ row, line: { number, href, source: u.href } })
    } catch { continue }
  }
  const selected = primaryCompanyLine(result, host, lead.source_url, r => r.line.number, r => r.line.source)
  return selected ? [selected] : []
}

// A business line is never a person's direct dial or an email readiness signal.
export function companyLines(lead: PhoneLead<PhoneFact>) {
  return companyLineRows(lead).map(({ line }) => line)
}
