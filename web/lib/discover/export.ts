import type { Db } from '../db/client.ts'
import { discoverContact, isDiscoverLead } from './card.ts'
import { PROVIDER_EMAIL_SAID, PROVIDER_EMAIL_SOURCE } from '../people/provider-email.ts'
import type { BestPerson } from '../people/best-person.ts'

// The spreadsheet's person and contact columns for a discovery lead: what its card shows (discoverContact), read from the
// same stored rows. Quest on staging 8132d324 (#1571): the card showed a published address and a named person, and every
// Contact and Best Person cell in the download was empty, because the export only read the old engine's people rows.
// Tenant-scoped on both sides, as bestPeople is: the row carries the tenant and its lead belongs to a scan that tenant owns.
// email_found_via: set when the contact was found by the work-email lookup, so the words travel with the address (withBestPerson).
export interface DiscoverExportFields { contact?: string; name?: string; best_person?: string; best_person_title?: string; best_person_link?: string; best_person_found_via?: string; email_found_via?: string }
type Row = { lead_id: string; source_kind?: unknown; name?: unknown; contact?: unknown }
const CHUNK = 400
export async function discoverExportFields(db: Db, tenantId: string, rows: Row[]): Promise<Map<string, DiscoverExportFields>> {
  const out = new Map<string, DiscoverExportFields>()
  const leads = rows.filter(r => isDiscoverLead({ source_kind: typeof r.source_kind === 'string' ? r.source_kind : null }))
  if (leads.length === 0 || !(await db.get('SELECT 1 AS x FROM lead_enrichments LIMIT 0').then(() => true, () => false))) return out
  const domains = new Map<string, string | null>()
  const byLead = new Map<string, { kind: string; connector: string; value: string; label: string | null; source_url: string | null }[]>()
  for (let i = 0; i < leads.length; i += CHUNK) {
    const ids = leads.slice(i, i + CHUNK).map(r => r.lead_id)
    const enr = await db.all<{ lead_id: string; company_domain: string | null; kind: string; connector: string; value: string; label: string | null; source_url: string | null }>(
      `SELECT e.lead_id, l.company_domain, e.kind, e.connector, e.value, e.label, e.source_url FROM lead_enrichments e
       JOIN leads l ON l.id = e.lead_id JOIN scan_jobs j ON j.id = l.scan_job_id
       WHERE e.tenant_id = ? AND j.user_id = ? AND l.quarantined_at IS NULL AND e.connector = 'discover'
         AND e.kind IN ('person', 'email', 'linkedin') AND e.lead_id IN (${ids.map(() => '?').join(', ')})
       ORDER BY e.insert_seq`, [tenantId, tenantId, ...ids])
    for (const e of enr) {
      domains.set(e.lead_id, e.company_domain)
      byLead.set(e.lead_id, [...(byLead.get(e.lead_id) ?? []), e])
    }
  }
  for (const r of leads) {
    const c = discoverContact({ source_kind: 'discover', name: typeof r.name === 'string' ? r.name : null, company_domain: domains.get(r.lead_id), enrichments: byLead.get(r.lead_id) ?? [] })
    if (!c) continue
    const f: DiscoverExportFields = {}
    if (c.email && !(typeof r.contact === 'string' && r.contact.trim())) f.contact = c.email.address
    if (c.person) {
      if (!(typeof r.name === 'string' && r.name.trim())) f.name = c.person.name
      f.best_person = c.person.name
      f.best_person_title = c.person.title ?? ''
      f.best_person_link = c.person.linkedin ?? c.person.source ?? ''
      // the stored source is the page that names the person when the run gave one, else the lead's proof page: say only that it is the recorded source
      f.best_person_found_via = c.person.source ? `recorded source: ${c.person.source}` : ''
      if (c.email?.source === PROVIDER_EMAIL_SOURCE) {
        f.email_found_via = `email ${PROVIDER_EMAIL_SAID}`
        f.best_person_found_via = [f.best_person_found_via, f.email_found_via].filter(Boolean).join('; ')
      }
    }
    out.set(r.lead_id, f)
  }
  return out
}

// The spreadsheet row's person and contact fields. When the company's own site names the buyer (bestPeople), its person columns are
// kept and this lead's discovery rows supply only the contact and name; an address found by lookup still says so in Found Via.
export function withBestPerson(best: BestPerson | undefined, found: DiscoverExportFields | undefined, row: { contact?: unknown; name?: unknown }): Partial<Record<keyof DiscoverExportFields, unknown>> | undefined {
  if (!best?.best_person) return found
  const lookup = found?.contact && found.email_found_via ? { best_person_found_via: [best.best_person_found_via, found.email_found_via].filter(Boolean).join('; ') } : {}
  return { contact: found?.contact ?? row.contact, name: found?.name ?? row.name, ...lookup }
}
