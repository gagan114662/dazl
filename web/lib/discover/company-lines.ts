// A business line is never a person's direct dial or an email readiness signal.
export function companyLines(lead: {
  quarantined_at?: number | string | null
  company_domain?: string | null
  enrichments?: readonly { connector?: string; kind: string; value?: string; source_url?: string | null }[]
}) {
  const result: { number: string; href: string; source: string }[] = []
  if (lead.quarantined_at != null) return result
  const host = lead.company_domain?.toLowerCase().replace(/^www\./, '')
  for (const row of lead.enrichments ?? []) {
    if (row.connector !== 'sitecrawl' || row.kind !== 'company_phone' || !row.source_url || !row.value) continue
    try {
      const u = new URL(row.source_url)
      if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash ||
          (host && u.hostname !== host && !u.hostname.endsWith('.' + host))) continue
      const number = row.value.trim()
      if (!/^\+?[\d() .-]{8,40}$/.test(number)) continue
      const dial = number.replace(/^(\+\d{1,3})\s*\(0\)/, '$1').replace(/[^\d+]/g, '')
      if (!/^\+?\d{8,15}$/.test(dial)) continue
      const href = 'tel:' + dial
      if (!result.some(r => r.href === href)) result.push({ number, href, source: u.href })
      if (result.length === 3) break
    } catch { continue }
  }
  return result
}
