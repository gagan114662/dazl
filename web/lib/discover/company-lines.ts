import { toE164 } from '../outreach/phone.ts'

// A hosted customer page on a vendor's subdomain can name someone else's number.
// Limit saved phones to the company's own home, office, contact and people pages.
export function contactPageOnSite(raw: string, site: string): boolean {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.hostname.replace(/^www\./, '') !== site.replace(/^www\./, '') ||
        u.port || u.username || u.password || u.hash || u.search) return false
    return /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?(?:(?:contact(?:-us|o|ez-nous)?|kontakt|contato|impressum|nous-contacter|about(?:-us)?|offices?|locations?|(?:our-)?team|leadership|people|staff|management)(?:\/[^/]+){0,2}\/?)?$/i.test(u.pathname)
  } catch { return false }
}

// A business line is never a person's direct dial or an email readiness signal.
export function companyLines(lead: {
  quarantined_at?: number | string | null
  company_domain?: string | null
  enrichments?: readonly { connector?: string; kind: string; value?: string; source_url?: string | null }[]
}) {
  const result: { number: string; href: string; source: string }[] = []
  if (lead.quarantined_at != null) return result
  const host = lead.company_domain?.toLowerCase().replace(/^www\./, '')
  if (!host || !lead.enrichments?.some(row => row.connector === 'sitecrawl' &&
      row.kind === 'domain_check' && row.value?.toLowerCase() === host + '|identity_checked')) return result
  for (const row of lead.enrichments ?? []) {
    if (row.connector !== 'sitecrawl' || row.kind !== 'company_phone' || !row.source_url || !row.value) continue
    if (!contactPageOnSite(row.source_url, host)) continue
    try {
      const u = new URL(row.source_url)
      const number = row.value.trim()
      if (!/^\+?[\d() .-]{8,40}$/.test(number)) continue
      const dial = toE164(number) ?? number.replace(/[^\d+]/g, '')
      if (!/^\+?\d{8,15}$/.test(dial)) continue
      const href = 'tel:' + dial
      if (!result.some(r => r.href === href)) result.push({ number, href, source: u.href })
      if (result.length === 3) break
    } catch { continue }
  }
  return result
}
