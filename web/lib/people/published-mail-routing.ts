import type Database from 'better-sqlite3'
import { enrichmentsForLeadsDb, refreshEnrichmentTx } from '../connectors/store.ts'
import { sqliteDb, type Db } from '../db/client.ts'
import { emailOnCompanySite, isDiscoverLead, isPageProvenEmail } from '../discover/card.ts'
import { legacyPublishedEmails, type LegacyEmailLead } from '../journey.ts'
import { readContextLabel } from '../outreach/contact-context.ts'
import { PUBLISHED_EMAIL_RE, classifyPurpose } from '../outreach/published-email.ts'
import { personalMailbox } from '../outreach/work-mailbox.ts'
import { lookupPublishedMx } from './email-check.ts'
import { captureError } from '../ops/errors.ts'

type RoutingScope = { tenantId: string; jobId: string } & ({ attempts: number; leadIds?: never } | { leadIds: readonly string[]; attempts?: never })

type RoutingJob = { attempts: number; status: string; icp: string | null }
const OWNED_ATTEMPT = 'SELECT 1 FROM scan_jobs WHERE user_id = ? AND id = ? AND attempts = ? AND status = ?'

export async function recordPublishedMailRouting(handle: Database.Database, scope: RoutingScope,
  options: { signal?: AbortSignal; current?: () => boolean } = {}): Promise<void> {
  const { tenantId, jobId, leadIds } = scope
  const deadline = AbortSignal.timeout(8_000)
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
  const available = () => !signal.aborted && options.current?.() !== false
  try {
    if (leadIds?.length === 0 || !available()) return
    const db = sqliteDb(handle)
    const job = await db.get<RoutingJob>('SELECT attempts, status, icp FROM scan_jobs WHERE user_id = ? AND id = ?', [tenantId, jobId])
    if (!job || job.status === 'running' || job.status === 'pending') return
    if (!leadIds && (job.status !== 'done' || job.attempts !== scope.attempts)) return
    await savePublishedMailRouting(db, scope, job, available)
  } catch (error) {
    captureError(error, { source: 'worker', where: 'published-mail-routing', tenantId, ref: jobId })
  }
}

async function savePublishedMailRouting(db: Db, { tenantId, jobId, leadIds }: RoutingScope,
  job: RoutingJob, available: () => boolean): Promise<void> {
  const selected = JSON.stringify(Object.fromEntries(leadIds?.map(id => [id, true]) ?? []))
  const leads = await db.all<LegacyEmailLead & { name: string | null }>(`SELECT l.id, l.name, l.company_domain, l.contact, l.source_url, l.source_kind, l.evidence_excerpt
    FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = ?
    WHERE j.id = ? AND l.quarantined_at IS NULL AND (? = 0 OR l.id IN (SELECT key FROM json_each(?)))`,
  [tenantId, jobId, leadIds ? 1 : 0, selected])
  const evidence = await enrichmentsForLeadsDb(db, tenantId, leads.map(l => l.id))
  const domains = new Map<string, { id: string; source: string; address: string }[]>()
  for (const lead of leads) {
    const enrichments = evidence[lead.id] ?? []
    const discover = isDiscoverLead(lead)
    // Source review and mail routing are separate. A confirmed mail server must not release a proof hold.
    const published = discover || leadIds
      ? enrichments.filter(row => discover ? isPageProvenEmail(row) : row.connector === 'sitecrawl' && row.kind === 'email')
        .flatMap(row => {
          const address = row.value.trim().toLowerCase()
          return PUBLISHED_EMAIL_RE.test(address) && !personalMailbox(address) && emailOnCompanySite(address, row.source_url, lead.company_domain) &&
            classifyPurpose(address, readContextLabel(row.label, row.source_url)).purpose !== 'non-sales' ? [{ address, source: row.source_url }] : []
        })
      : legacyPublishedEmails({ ...lead, enrichments, icp: job.icp })
    const seen = new Set<string>()
    for (const { address, source } of published) {
      const domain = address.split('@')[1]
      if (!domain || seen.has(domain) || source.length > 500 || !source.startsWith('http')) continue
      seen.add(domain)
      const ref = { id: lead.id, source, address }
      const group = domains.get(domain)
      if (group) group.push(ref)
      else domains.set(domain, [ref])
    }
  }
  // Share each DNS result across all leads at the domain. Retrying and writing both require the same scan owner.
  const groups = [...domains]
  const owner = [tenantId, jobId, job.attempts, job.status]
  const ownsAttempt = async () => available() && !!(await db.get(OWNED_ATTEMPT, owner)) && available()
  for (let i = 0; i < groups.length && available(); i += 10) {
    if (!(await ownsAttempt())) return
    const batch = await Promise.all(groups.slice(i, i + 10).map(async ([domain, refs]) => ({
      domain, refs, check: await lookupPublishedMx(refs[0].address, undefined, undefined, ownsAttempt),
    })))
    await db.tx(function* (tx) {
      if (!available() || !(yield* tx.get(OWNED_ATTEMPT, owner))) return
      for (const { domain, refs, check } of batch) {
        if (!check.verdict) continue
        for (const { id, source } of refs) yield* refreshEnrichmentTx(tx, tenantId, id, {
          connector: 'scan:deliverability', kind: 'deliverability', value: `@${domain}|${check.verdict}`, source_url: source,
          label: null, confidence: null, source_date: new Date(check.checked_at * 1000).toISOString().slice(0, 10), retrieved_at: check.checked_at,
        })
      }
    })
  }
}
