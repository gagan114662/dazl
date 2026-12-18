import { companyLineRows } from '@/lib/discover/company-lines'

type Fact = {
  connector?: string; kind: string; value: string; source_url: string
  label?: string | null; source_date?: string | null; retrieved_at?: number
}

// Only present lines classified at the point the public page was read. Legacy
// records have no distinction between a main line and an employee's mobile.
export function CompanyPhones({ lead }: { lead: {
  company_domain?: string | null; quarantined_at?: number | null; enrichments?: Fact[]
} }) {
  const phones = companyLineRows(lead).flatMap(({ line, row }) => {
    if (row.label !== 'Company main line') return []
    const seen = row.retrieved_at && row.retrieved_at > 0
      ? new Date(row.retrieved_at * 1000)
      : new Date((row.source_date ?? '') + 'T00:00:00Z')
    if (!Number.isFinite(seen.getTime())) return []
    const day = seen.toISOString().slice(0, 10)
    return [{ ...line, day }]
  })
  if (!phones.length) return null
  return <div className="mt-2 text-xs text-[var(--ink-2)]">
    {phones.map(({ number, source, day }) => <div key={number} data-testid="company-phone" className="flex flex-wrap items-center gap-x-2">
      <span>Company main line <bdi className="font-medium text-[var(--ink)]">{number}</bdi></span>
      <a className="inline-flex items-center min-h-11 underline underline-offset-2" href={source}
        target="_blank" rel="noopener noreferrer nofollow">Source</a>
      <span>Seen <time dateTime={day}>{day}</time></span>
    </div>)}
    <p>Before calling or texting a U.S. or Canadian number, check consent and do-not-call rules.</p>
  </div>
}
