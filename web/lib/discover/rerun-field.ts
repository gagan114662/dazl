// #1402: look up ONE missing field of a saved lead again, without a new search.
//
// It runs the same free read of the company's own website a search runs for each shown lead when it finishes (crawlJob in its
// company-first mode: https only, robots.txt, the homepage must name the company, own-domain addresses with the page that
// prints them), for this one lead and this one website, and carries only the field that was asked for onto the lead
// (carryCrawledContact, the search's own rule). Nothing is worked out or guessed: a field the website does not print stays
// missing. No model call, no paid search, no reservation: the answer says the cost was nothing, and the search it belongs to
// (job_id) is the same one, with its spending untouched.
//
// Unchanged by a lookup: the lead's own row (company, website, signal, proof, date, review state), every field that was not
// asked for, drafts and sends. A field that already has a value is returned as it is and nothing is read (asking twice is safe).
import type Database from 'better-sqlite3'
import { sqliteDb } from '../db/client.ts'
import { crawlJob, sitecrawlEnabled, type Get } from '../connectors/sitecrawl.ts'
import { enrichmentsForLeads } from '../connectors/store.ts'
import { carryCrawledContact, savedLeadContactRules, type Job } from '../scan/runner.ts'
import { discoverContact, discoverSite } from './card.ts'
import { fieldValue, missingFieldOffers, rerunRefusal, type FieldOffer, type RerunField } from './missing-field.ts'

export const ON_YOUR_LISTS = 'This company is on your rejected or excluded list, so nothing is looked up for it.'
export const SEARCH_RUNNING = 'The search this lead came from is still running. Its own website read comes first; try again when it has finished.'

type Found = { field: RerunField; job_id: string; cost_usd: 0; value: string | null; source_url: string | null }
export type RerunResult =
  | { status: 'not_found' | 'disabled' }
  | { status: 'not_offered' | 'search_running'; says: string }
  | ({ status: 'already_present' | 'found' | 'nothing_new' } & Found)

type LeadRow = { id: string; scan_job_id: string; company: string; company_domain: string | null; name: string | null; source_url: string; source_kind: string | null
  signal: string | null; evidence_excerpt: string | null; event_date: string | null; review_reason: string | null; quarantined_at: number | null; evidence_purged_at: number | null; job_status: string }
const LEAD_SQL = `SELECT l.id, l.scan_job_id, l.company, l.company_domain, l.name, l.source_url, l.source_kind, l.signal, l.evidence_excerpt, l.event_date,
    l.review_reason, l.quarantined_at, l.evidence_purged_at, j.status AS job_status
  FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?`

async function load(db: Database.Database, tenantId: string, leadId: string) {
  const row = await sqliteDb(db).get<LeadRow>(LEAD_SQL, [leadId, tenantId])
  return row ? { row, lead: { ...row, enrichments: enrichmentsForLeads(db, tenantId, [leadId])[leadId] ?? [] } } : null
}

// What can be looked up again for this lead and what each lookup costs, before anything runs. null: not this tenant's lead.
export async function rerunFieldOffers(db: Database.Database, tenantId: string, leadId: string): Promise<{ job_id: string; fields: FieldOffer[]; says: string | null } | null> {
  const found = await load(db, tenantId, leadId)
  return found ? { job_id: found.row.scan_job_id, fields: missingFieldOffers(found.lead), says: rerunRefusal(found.lead) } : null
}

// The rows the website read left on the lead that are not the field asked for: a phone line, and for a person lookup an address
// (or for an address lookup a person the lead did not name). Only rows this read added are removed; earlier ones are not touched.
const otherChannels = (field: 'person' | 'email', named: boolean): string[] =>
  field === 'person' ? ['phone', 'company_phone', 'email', 'company_route'] : ['phone', 'company_phone', ...(named ? [] : ['person'])]

export async function rerunLeadField(db: Database.Database, tenantId: string, leadId: string, field: RerunField,
  deps: { get?: Get; gapMs?: number; env?: Record<string, string | undefined>; signal?: AbortSignal; now?: number } = {}): Promise<RerunResult> {
  const d = sqliteDb(db)
  const found = await load(db, tenantId, leadId)
  if (!found) return { status: 'not_found' }
  const { row, lead } = found
  const refusal = rerunRefusal(lead)
  if (refusal) return { status: 'not_offered', says: refusal }
  const answer = (status: 'already_present' | 'found' | 'nothing_new', of: typeof lead): RerunResult => {
    const v = fieldValue(of, field)
    return { status, field, job_id: row.scan_job_id, cost_usd: 0, value: v?.value ?? null, source_url: v?.source_url ?? null }
  }
  const offer = missingFieldOffers(lead).find(o => o.field === field)!
  if (!offer.missing) return answer('already_present', lead)
  const site = discoverSite(row.company_domain)
  if (offer.lookup !== 'free' || field === 'website' || !site) return { status: 'not_offered', says: offer.says }
  if (row.job_status === 'pending' || row.job_status === 'running') return { status: 'search_running', says: SEARCH_RUNNING }
  if (!sitecrawlEnabled(deps.env)) return { status: 'disabled' }
  const job = await d.get<Job>('SELECT * FROM scan_jobs WHERE id = ? AND user_id = ?', [row.scan_job_id, tenantId])
  if (!job) return { status: 'not_found' }
  const rules = savedLeadContactRules(db, job, { company: row.company, domain: site, evidence_url: row.source_url, event_date: row.event_date })
  if (rules.held()) return { status: 'not_offered', says: ON_YOUR_LISTS }

  const crawled = async () => (await d.all<{ id: string; kind: string }>("SELECT id, kind FROM lead_enrichments WHERE tenant_id = ? AND lead_id = ? AND connector = 'sitecrawl'", [tenantId, leadId]))
  const before = new Set((await crawled()).map(r => r.id))
  await crawlJob(db, tenantId, row.scan_job_id, {
    leads: [{ id: row.id, company: row.company, source_url: row.source_url, signal: row.signal, evidence_excerpt: row.evidence_excerpt }],
    textSites: [{ leadId: row.id, company: row.company, website: site }],
    companyFirstContacts: true, onlySite: site,
    allowContact: (_id, host, value) => host === site && rules.allowContact(host, value),
    ...(deps.get ? { get: deps.get } : {}), ...(deps.gapMs !== undefined ? { gapMs: deps.gapMs } : {}), ...(deps.env ? { env: deps.env } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}), ...(deps.now !== undefined ? { now: deps.now } : {}),
  })
  // The lead as it is NOW: one that was rejected, sent to review or filled in while the website answered takes nothing.
  const after = await load(db, tenantId, leadId)
  const still = after && !rerunRefusal(after.lead) && discoverSite(after.row.company_domain) === site &&
    missingFieldOffers(after.lead).some(o => o.field === field && o.missing)
  const named = after ? discoverContact(after.lead)?.person?.name ?? null : null
  if (still) carryCrawledContact(db, tenantId, leadId, named, rules.denied, field)
  const drop = otherChannels(field, !!named)
  for (const r of await crawled()) {
    if (!before.has(r.id) && (!still || drop.includes(r.kind)))
      await d.run("DELETE FROM lead_enrichments WHERE id = ? AND tenant_id = ? AND lead_id = ? AND connector = 'sitecrawl'", [r.id, tenantId, leadId])
  }
  const done = await load(db, tenantId, leadId)
  if (!done) return { status: 'not_found' }
  return answer(fieldValue(done.lead, field) ? 'found' : 'nothing_new', done.lead)
}
