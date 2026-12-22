import { addEnrichmentTx, type Enrichment } from '../connectors/store.ts'
import type { Db } from '../db/client.ts'
import { COMPANY_INBOX_LABEL, discoverEmailLabel } from '../discover/card.ts'
import { samePerson } from '../discover/enrich.ts'
import { ownCompletedAttemptStep, type ScanAttempt } from './lifecycle-sql.ts'

// A company inbox is separate from the single buyer and the address printed beside that buyer.
export async function carryCrawledContact(db: Db, tenantId: string, leadId: string, person: string | null,
  denied: (name: string | null, email: string | null) => boolean, only?: 'person' | 'email', attempt?: ScanAttempt): Promise<void> {
  await db.tx(function* (t) {
    if (attempt && (attempt.user_id !== tenantId || !(yield* ownCompletedAttemptStep(t, attempt)))) return
    // Two passes over the same lead must see one another's published inbox before adding a second one.
    const lock = t.kind === 'pg' ? ' FOR UPDATE OF l' : ''
    const own = yield* t.get(`SELECT l.id FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
      WHERE l.id = ? AND j.user_id = ?${attempt ? ' AND j.id = ?' : ''}${lock}`, [leadId, tenantId, ...(attempt ? [attempt.id] : [])])
    if (!own) return
    const stored = yield* t.all<Enrichment>(`SELECT connector, kind, value, label, confidence, source_url, source_date, retrieved_at
      FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND (
        (connector = 'sitecrawl' AND kind IN ('company_route', 'person', 'email')) OR (connector = 'discover' AND kind = 'email'))`, [tenantId, leadId])
    const siteRows = stored.filter(row => row.connector === 'sitecrawl')
    const route = siteRows.find(row => row.kind === 'company_route' && row.value && row.source_url)
    if (only !== 'person' && route && !denied(null, route.value) && !stored.some(row => row.connector === 'discover' && row.label === COMPANY_INBOX_LABEL))
      yield* addEnrichmentTx(t, tenantId, leadId, { ...route, connector: 'discover', kind: 'email', label: COMPANY_INBOX_LABEL })
    const buyers = siteRows.filter(row => row.kind === 'person')
    if (buyers.length !== 1) return
    const [buyer] = buyers
    const [name] = buyer.value.split(',')
    if (person && !samePerson(person, name)) return
    const addresses = siteRows.filter(row => row.kind === 'email' && row.source_url === buyer.source_url)
    if (denied(name, null) || addresses.some(row => denied(name, row.value))) return
    if (!person && only !== 'email') yield* addEnrichmentTx(t, tenantId, leadId, { ...buyer, connector: 'discover' })
    // A one-field email lookup must not publish the address of a different, newly discovered person.
    if (addresses.length === 1 && only !== 'person' && (only !== 'email' || person)) {
      const comma = buyer.value.indexOf(', ')
      const label = discoverEmailLabel(addresses[0].value, comma < 0 ? buyer.value : buyer.value.slice(0, comma), comma < 0 ? null : buyer.value.slice(comma + 2))
      yield* addEnrichmentTx(t, tenantId, leadId, { ...addresses[0], connector: 'discover', label })
    }
  })
}
