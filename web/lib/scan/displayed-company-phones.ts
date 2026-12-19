import { companyLineRows } from '../discover/company-lines.ts'

type Fact = {
  connector?: string; kind: string; value: string; source_url?: string | null
  label?: string | null; source_date?: string | null; retrieved_at?: number | null
}

// Only present lines classified at the point the public page was read. Legacy
// records have no distinction between a main line and an employee's mobile.
export function displayedCompanyPhones(lead: {
  company_domain?: string | null; source_url?: string | null; quarantined_at?: number | null; enrichments?: Fact[]
}) {
  return companyLineRows(lead).flatMap(({ line, row }) => {
    if (row.label !== 'Company main line') return []
    const seen = row.retrieved_at && row.retrieved_at > 0
      ? new Date(row.retrieved_at * 1000)
      : new Date((row.source_date ?? '') + 'T00:00:00Z')
    if (!Number.isFinite(seen.getTime())) return []
    const day = seen.toISOString().slice(0, 10)
    return [{ ...line, day }]
  })
}
