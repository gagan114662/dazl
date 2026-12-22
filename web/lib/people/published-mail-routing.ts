import type Database from 'better-sqlite3'
import { enrichmentsForLeads, refreshEnrichment } from '../connectors/store.ts'
import { emailOnCompanySite, isDiscoverLead, isPageProvenEmail } from '../discover/card.ts'
import { legacyPublishedEmails, type LegacyEmailLead } from '../journey.ts'
import { readContextLabel } from '../outreach/contact-context.ts'
import { PUBLISHED_EMAIL_RE, classifyPurpose } from '../outreach/published-email.ts'
import { personalMailbox } from '../outreach/work-mailbox.ts'
import { lookupPublishedMx } from './email-check.ts'
import { captureError } from '../ops/errors.ts'

type RoutingScope = { tenantId: string; jobId: string } & ({ attempts: number; leadIds?: never } | { leadIds: readonly string[]; attempts?: never })

export async function recordPublishedMailRouting(db: Database.Database, scope: RoutingScope,
  options: { signal?: AbortSignal; current?: () => boolean } = {}): Promise<void> {
  const { tenantId, jobId, leadIds } = scope
  const deadline = AbortSignal.timeout(8_000)
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
  try {
    if (signal.aborted || leadIds?.length === 0 || options.current?.() === false) return
    const job = db.prepare('SELECT attempts, status, icp FROM scan_jobs WHERE user_id = ? AND id = ?')
      .get(tenantId, jobId) as { attempts: number; status: string; icp: string | null } | undefined
    if (!job || job.status === 'running' || job.status === 'pending') return
    if (!leadIds && (job.status !== 'done' || job.attempts !== scope.attempts)) return
    const owner = db.prepare('SELECT 1 FROM scan_jobs WHERE user_id = ? AND id = ? AND attempts = ? AND status = ?')
    const owned = () => options.current?.() !== false && owner.get(tenantId, jobId, job.attempts, job.status) !== undefined
    await savePublishedMailRouting(db, scope, job.icp, signal, owned)
  } catch (error) {
    captureError(error, { source: 'worker', where: 'published-mail-routing', tenantId, ref: jobId })
  }
}

async function savePublishedMailRouting(db: Database.Database, { tenantId, jobId, leadIds }: RoutingScope,
  icp: string | null, signal: AbortSignal, owned: () => boolean): Promise<void> {
  const leads = db.prepare(`SELECT l.id, l.name, l.company_domain, l.contact, l.source_url, l.source_kind, l.evidence_excerpt
    FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = ?
    WHERE j.id = ? AND l.quarantined_at IS NULL AND ${leadIds ? 'l.id IN (SELECT value FROM json_each(?))' : 'l.review_reason IS NULL'}`)
    .all(...(leadIds ? [tenantId, jobId, JSON.stringify(leadIds)] : [tenantId, jobId])) as (LegacyEmailLead & { name: string | null })[]
  const evidence = enrichmentsForLeads(db, tenantId, leads.map(l => l.id))
  const domains = new Map<string, { id: string; source: string; address: string }[]>()
  for (const lead of leads) {
    const enrichments = evidence[lead.id] ?? []
    const discover = isDiscoverLead(lead)
    // An on-demand crawl can publish an address before a website or source review. DNS is not that approval.
    const published = discover || leadIds
      ? enrichments.filter(row => discover ? isPageProvenEmail(row) : row.connector === 'sitecrawl' && row.kind === 'email')
        .flatMap(row => {
          const address = row.value.trim().toLowerCase()
          return PUBLISHED_EMAIL_RE.test(address) && !personalMailbox(address) && emailOnCompanySite(address, row.source_url, lead.company_domain) &&
            classifyPurpose(address, readContextLabel(row.label, row.source_url)).purpose !== 'non-sales' ? [{ address, source: row.source_url }] : []
        })
      : legacyPublishedEmails({ ...lead, enrichments, icp })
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
  // One bounded DNS lookup per domain, not per lead. Write only while the same attempt owns the scan.
  const groups = [...domains]
  for (let i = 0; i < groups.length && !signal.aborted && owned(); i += 10) {
    const batch = await Promise.all(groups.slice(i, i + 10).map(async ([domain, refs]) => ({ domain, refs, check: await lookupPublishedMx(refs[0].address) })))
    db.transaction(() => {
      if (!owned() || signal.aborted) return
      for (const { domain, refs, check } of batch) {
        if (!check.verdict) continue
        for (const { id, source } of refs) refreshEnrichment(db, tenantId, id, {
          connector: 'scan:deliverability', kind: 'deliverability', value: `@${domain}|${check.verdict}`, source_url: source,
          label: null, confidence: null, source_date: new Date(check.checked_at * 1000).toISOString().slice(0, 10), retrieved_at: check.checked_at,
        })
      }
    }).immediate()
  }
}
