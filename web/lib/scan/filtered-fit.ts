const REASONS = {
  competitor_excluded: 'Research identified this company as a competitor.',
  outside_service_area: 'Research placed this company outside the requested area.',
  buyer_fit_not_established: 'Research could not establish whether this company is a buyer.',
  qualify_below_bar: 'Research scored this company below the offer-fit threshold.',
} as const

type FitReason = keyof typeof REASONS
export type FilteredFit = { company: string; source_url: string | null; reason: string }

export function filteredFitReport(report: unknown): { filtered: FilteredFit[]; partial: boolean } | null {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null
  const r = report as { discover?: { fit_filter_recorded?: unknown; fit_filter_complete?: unknown }; candidates?: unknown; truncated?: { candidates?: unknown }; truncated_for_size?: unknown }
  if (r.discover?.fit_filter_recorded !== true || !Array.isArray(r.candidates)) return null
  const filtered: FilteredFit[] = [], seen = new Set<string>()
  for (const raw of r.candidates) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const candidate = raw as { company?: unknown; url?: unknown; fate?: unknown }
    if (typeof candidate.company !== 'string' || typeof candidate.fate !== 'string') continue
    const prefix = 'dropped:fit_filter:'
    if (!candidate.fate.startsWith(prefix)) continue
    const code = candidate.fate.slice(prefix.length)
    if (!Object.hasOwn(REASONS, code)) continue
    const company = candidate.company.trim()
    if (!company) continue
    const source = typeof candidate.url === 'string' && candidate.url.length < 300 ? candidate.url : ''
    let sourceUrl: string | null = null
    try { const url = new URL(source); if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) sourceUrl = url.href } catch { sourceUrl = null }
    const key = `${company.toLocaleLowerCase('en-US')}|${sourceUrl ?? ''}|${code}`
    if (seen.has(key)) continue
    seen.add(key)
    filtered.push({ company, source_url: sourceUrl, reason: REASONS[code as FitReason] })
  }
  return { filtered, partial: r.discover?.fit_filter_complete !== true || r.truncated_for_size === true || (typeof r.truncated?.candidates === 'number' && r.truncated.candidates > 0) }
}
