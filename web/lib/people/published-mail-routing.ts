import type Database from 'better-sqlite3'
import { enrichmentsForLeads, refreshEnrichment } from '../connectors/store.ts'
import { emailOnCompanySite, isDiscoverLead, isPageProvenEmail } from '../discover/card.ts'
import { legacyPublishedEmails, type LegacyEmailLead } from '../journey.ts'
import { classifyPurpose } from '../outreach/published-email.ts'
import { personalMailbox } from '../outreach/work-mailbox.ts'
import { lookupPublishedMx } from './email-check.ts'

export async function savePublishedMailRouting(db: Database.Database, job: { user_id: string; id: string; attempts: number; icp?: string | null }, signal: AbortSignal): Promise<void> {
  const owned = () => db.prepare(`SELECT 1 FROM scan_jobs WHERE user_id = ? AND id = ? AND attempts = ? AND status = 'done'`)
    .get(job.user_id, job.id, job.attempts) !== undefined
  if (signal.aborted || !owned()) return
  const leads = db.prepare(`SELECT l.id, l.name, l.company_domain, l.contact, l.source_url, l.source_kind, l.evidence_excerpt
    FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = ?
    WHERE j.id = ? AND l.quarantined_at IS NULL AND l.review_reason IS NULL`).all(job.user_id, job.id) as (LegacyEmailLead & { name: string | null })[]
  const evidence = enrichmentsForLeads(db, job.user_id, leads.map(l => l.id))
  const domains = new Map<string, { id: string; source: string; address: string }[]>()
  for (const lead of leads) {
    const enrichments = evidence[lead.id] ?? []
    const published = isDiscoverLead(lead)
      ? enrichments.filter(isPageProvenEmail).map(row => ({ address: row.value.trim().toLowerCase(), source: row.source_url }))
        .filter(({ address, source }) => !personalMailbox(address) && classifyPurpose(address).purpose !== 'non-sales' && emailOnCompanySite(address, source, lead.company_domain))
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
  // One bounded DNS lookup per domain, not per lead. Write only while the same attempt owns the scan.
  const groups = [...domains]
  for (let i = 0; i < groups.length && !signal.aborted && owned(); i += 10) {
    const batch = await Promise.all(groups.slice(i, i + 10).map(async ([domain, refs]) => ({ domain, refs, check: await lookupPublishedMx(refs[0].address) })))
    db.transaction(() => {
      if (!owned() || signal.aborted) return
      for (const { domain, refs, check } of batch) {
        if (!check.verdict) continue
        for (const { id, source } of refs) refreshEnrichment(db, job.user_id, id, {
          connector: 'scan:deliverability', kind: 'deliverability', value: `@${domain}|${check.verdict}`, source_url: source,
          label: null, confidence: null, source_date: new Date(check.checked_at * 1000).toISOString().slice(0, 10), retrieved_at: check.checked_at,
        })
      }
    }).immediate()
  }
}
