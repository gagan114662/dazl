import { hasCompanyFirstBudget } from '../company-first/product-discovery.ts'
import { enrichmentsForLeadsDb } from '../connectors/store.ts'
import type { Db } from '../db/client.ts'
import { discoverSite } from '../discover/card.ts'
import { publicSourceUrl } from '../outreach/provenance.ts'
import { buyerRolesOf, leadPerson } from '../people/lead-person.ts'
import { peopleSearchable } from '../people/searchable-holds.ts'
import { companyFirstResults } from './company-first-results.ts'
import { identityOf } from './opportunity.ts'

interface SavedLead {
  id: string
  job_id: string
  company: string
  company_domain: string
  signal: string
  source_url: string | null
  contact: string | null
  review_reason: string | null
  icp: string | null
  run_budget: string | null
}

export async function readSavedCompany(db: Db, tenantId: string, domain: string) {
  const host = discoverSite(domain)
  if (!host) return []
  const rows = await db.all<SavedLead>(`
    SELECT l.id, j.id AS job_id, l.company, l.company_domain, l.signal, l.source_url, l.contact, l.review_reason, j.icp, j.run_budget
    FROM scan_jobs j JOIN leads l ON l.scan_job_id = j.id
    WHERE j.user_id = ? AND lower(trim(l.company_domain)) IN (?, ?)
      AND l.quarantined_at IS NULL AND trim(l.company) <> ''
      AND (l.fit IS NULL OR l.fit > 1)
    ORDER BY l.created_at DESC, l.insert_seq DESC
  `, [tenantId, host, 'www.' + host])
  const companyRows = rows.filter(row => discoverSite(row.company_domain) === host)
  // Use the same visibility verdict as Leads, including for earlier searches of this company.
  const gatedJobs = new Set(companyRows.filter(row => hasCompanyFirstBudget(row.run_budget)).map(row => row.job_id))
  const visibility = new Map<string, ReadonlySet<string> | undefined>()
  for (const jobId of gatedJobs) {
    visibility.set(jobId, (await companyFirstResults(db, tenantId, jobId))?.visibleIds)
  }
  const visibleRows = companyRows.filter(row => !gatedJobs.has(row.job_id) || visibility.get(row.job_id)?.has(row.id))
  const peopleRows = await enrichmentsForLeadsDb(db, tenantId, visibleRows.filter(row => peopleSearchable(row.review_reason)).map(row => row.id))
  return visibleRows.map(row => {
    const enrichments = peopleRows[row.id] ?? []
    const person = leadPerson(enrichments, buyerRolesOf(row.icp), undefined, identityOf(row, enrichments))
    return { id: row.id, jobId: row.job_id, company: row.company, signal: row.signal, source: publicSourceUrl(row.source_url), person }
  })
}
