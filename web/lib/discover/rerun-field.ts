// #1402: look up ONE missing field of a saved lead again, without a new search.
//
// It runs the same free read of the company's own website a search runs for each shown lead when it finishes (crawlJob in its
// company-first mode: https only, robots.txt, the homepage must name the company, own-domain addresses with the page that
// prints them), for this one lead and this one website. Nothing is worked out or guessed: a field the website does not print
// stays missing. No model call, no paid search, no reservation: the answer says the cost was nothing, and the search it
// belongs to (job_id) is the same one, with its spending untouched.
//
// The lookup never removes or changes anything it was not asked for (review of PR #2385). That website read is written for a
// search that owns its leads: before it fetches anything it withdraws the lead's stored contact rows, and it records pages,
// phones and identity notes as it goes. So it does not run on the account's store at all. It runs on a scratch store that
// holds a copy of this one lead and its search and nothing else, and is thrown away. Only when the website was read and the
// field was found are its rows written to the account's store, in a transaction that first checks the lead is still shown
// and the field still empty. A published address also gets its DNS routing evidence. A website that is down, slow or silent
// writes nothing.
//
// One lookup of a lead at a time: a named lease (lib/shared/lease.ts) is taken for the lead before anything is read and given
// back when it ends; a second request meanwhile is told a lookup is already running and reads nothing.
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { sqliteDb, type Db } from '../db/client.ts'
import { migrateAllSqlite } from '../db/sqlite-migrations.ts'
import { crawlJob, sitecrawlEnabled, type Get } from '../connectors/sitecrawl.ts'
import { addEnrichment, enrichmentsForLeads, type Enrichment } from '../connectors/store.ts'
import { carryCrawledContact, savedLeadContactRules, type Job } from '../scan/runner.ts'
import { recordPublishedMailRouting } from '../people/published-mail-routing.ts'
import { tryLease } from '../shared/lease.ts'
import { currentReviewedDomain } from '../signals/domain-basis.ts'
import { discoverContact, discoverSite } from './card.ts'
import { fieldValue, missingFieldOffers, rerunRefusal, type FieldOffer, type RerunField } from './missing-field.ts'

export const ON_YOUR_LISTS = 'This company is on your rejected or excluded list, so nothing is looked up for it.'
export const SEARCH_RUNNING = 'The search this lead came from is still running. Its own website read comes first; try again when it has finished.'
export const ALREADY_RUNNING = 'A lookup for this lead is already running. Wait for it to finish, then try again.'
// The longest one lookup may hold its lead: the route gives the website read 60 seconds.
const CLAIM_MS = 120_000
// app_leases is registered as holding no tenant data (lib/tenant/scope.ts), so account deletion never visits it and a claim a
// crash left behind stays as an expired row. Its name is therefore a digest: it carries neither the workspace nor the lead.
const claimName = (tenantId: string, leadId: string): string => 'lead-field:' + createHash('sha256').update(tenantId + '\n' + leadId).digest('hex')

type Found = { field: RerunField; job_id: string; cost_usd: 0; value: string | null; source_url: string | null }
// unreadable: the website did not answer (or not in time), so nothing is known and nothing was written.
export type RerunResult =
  | { status: 'not_found' | 'disabled' }
  | { status: 'not_offered' | 'search_running' | 'already_running'; says: string }
  | ({ status: 'already_present' | 'found' | 'nothing_new' | 'unreadable' } & Found)

type LeadRow = { id: string; scan_job_id: string; company: string; company_domain: string | null; name: string | null; source_url: string; source_kind: string | null
  signal: string | null; evidence_excerpt: string | null; event_date: string | null; event_date_proof: string | null; review_reason: string | null
  quarantined_at: number | null; evidence_purged_at: number | null; job_status: string }
const LEAD_SQL = `SELECT l.id, l.scan_job_id, l.company, l.company_domain, l.name, l.source_url, l.source_kind, l.signal, l.evidence_excerpt, l.event_date, l.event_date_proof,
    l.review_reason, l.quarantined_at, l.evidence_purged_at, j.status AS job_status
  FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?`
const withRows = (db: Database.Database, tenantId: string, row: LeadRow) => ({ ...row, enrichments: enrichmentsForLeads(db, tenantId, [row.id])[row.id] ?? [] })

async function load(db: Database.Database, tenantId: string, leadId: string) {
  const row = await sqliteDb(db).get<LeadRow>(LEAD_SQL, [leadId, tenantId])
  return row ? { row, lead: withRows(db, tenantId, row) } : null
}

// What can be looked up again for this lead and what each lookup costs, before anything runs. null: not this tenant's lead.
export async function rerunFieldOffers(db: Database.Database, tenantId: string, leadId: string): Promise<{ job_id: string; fields: FieldOffer[]; says: string | null } | null> {
  const found = await load(db, tenantId, leadId)
  return found ? { job_id: found.row.scan_job_id, fields: missingFieldOffers(found.lead), says: rerunRefusal(found.lead) } : null
}

// A throwaway store holding a copy of one search and one of its leads, with none of the lead's stored contact rows.
type Stored = Record<string, string | number | bigint | null>
async function scratchStore(job: Stored, lead: Stored): Promise<Database.Database> {
  const scratch = new Database(':memory:')
  try {
    migrateAllSqlite(scratch)
    const s = sqliteDb(scratch)
    const copy = (table: 'scan_jobs' | 'leads', row: Stored) => {
      const cols = Object.keys(row).filter(c => /^[a-z_][a-z0-9_]*$/i.test(c))
      return s.run(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map(c => row[c]))
    }
    // A lead is only ever added to a running search; the copy is never read for its status.
    await copy('scan_jobs', { ...job, status: 'running' })
    await copy('leads', lead)
    return scratch
  } catch (e) { scratch.close(); throw e }
}

export async function rerunLeadField(db: Database.Database, tenantId: string, leadId: string, field: RerunField,
  deps: { get?: Get; gapMs?: number; env?: Record<string, string | undefined>; signal?: AbortSignal; now?: number; leases?: Db } = {}): Promise<RerunResult> {
  const d = sqliteDb(db)
  const found = await load(db, tenantId, leadId)
  if (!found) return { status: 'not_found' }
  const { row, lead } = found
  const refusal = rerunRefusal(lead)
  if (refusal) return { status: 'not_offered', says: refusal }
  const answer = (status: 'already_present' | 'found' | 'nothing_new' | 'unreadable', of: Parameters<typeof fieldValue>[0]): RerunResult => {
    const v = status === 'unreadable' ? null : fieldValue(of, field)
    return { status, field, job_id: row.scan_job_id, cost_usd: 0, value: v?.value ?? null, source_url: v?.source_url ?? null }
  }
  const offer = missingFieldOffers(lead).find(o => o.field === field)!
  if (!offer.missing) return answer('already_present', lead)
  const site = discoverSite(row.company_domain)
  if (offer.lookup !== 'free' || field === 'website' || !site) return { status: 'not_offered', says: offer.says }
  if (row.job_status === 'pending' || row.job_status === 'running') return { status: 'search_running', says: SEARCH_RUNNING }
  if (!sitecrawlEnabled(deps.env)) return { status: 'disabled' }
  const job = await d.get<Stored>('SELECT * FROM scan_jobs WHERE id = ? AND user_id = ?', [row.scan_job_id, tenantId])
  const whole = await d.get<Stored>('SELECT * FROM leads WHERE id = ? AND scan_job_id = ?', [leadId, row.scan_job_id])
  if (!job || !whole) return { status: 'not_found' }
  const rules = savedLeadContactRules(db, job as unknown as Job, { company: row.company, domain: site, evidence_url: row.source_url, event_date: row.event_date, event_date_proof: row.event_date_proof })
  if (rules.held()) return { status: 'not_offered', says: ON_YOUR_LISTS }

  const claim = await tryLease(deps.leases ?? d, claimName(tenantId, leadId), { ttlMs: CLAIM_MS, stepBudgetMs: 1, heartbeat: false })
  if (!claim) return { status: 'already_running', says: ALREADY_RUNNING }
  let scratch: Database.Database | null = null
  try {
    scratch = await scratchStore(job, whole)
    const named = discoverContact(lead)?.person?.name ?? null
    // The scratch crawl must not inherit contact rows or mistake their absence for a withdrawn review.
    const hasCurrentReview = () => currentReviewedDomain(db, tenantId, leadId) === site
    let usedReview = false
    await crawlJob(scratch, tenantId, row.scan_job_id, {
      leads: [{ id: row.id, company: row.company, source_url: row.source_url, signal: row.signal, evidence_excerpt: row.evidence_excerpt }],
      textSites: [{ leadId: row.id, company: row.company, website: site }],
      companyFirstContacts: true, onlySite: site,
      hasOnlySiteReview: id => {
        if (id !== leadId || !hasCurrentReview()) return false
        usedReview = true
        return true
      },
      allowContact: (_id, host, value) => host === site && rules.allowContact(host, value),
      ...(deps.get ? { get: deps.get } : {}), ...(deps.gapMs !== undefined ? { gapMs: deps.gapMs } : {}), ...(deps.env ? { env: deps.env } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}), ...(deps.now !== undefined ? { now: deps.now } : {}),
    })
    // Success means the website answered: a page of it was read, in time. Anything else is not an answer.
    const read = await sqliteDb(scratch).get<{ n: number }>('SELECT count(*) AS n FROM crawl_pages WHERE tenant_id = ? AND scan_job_id = ? AND status = 200', [tenantId, row.scan_job_id])
    if (deps.signal?.aborted || !read || Number(read.n) === 0) return answer('unreadable', lead)
    carryCrawledContact(scratch, tenantId, leadId, named, rules.denied, field)
    const kind = field === 'person' ? 'person' : 'email'
    const fresh: Enrichment[] = (enrichmentsForLeads(scratch, tenantId, [leadId])[leadId] ?? []).filter(e => e.connector === 'discover' && e.kind === kind)
    // The lead as it is NOW, checked and written in one transaction: one that was rejected, sent to review, moved to another
    // website or filled in while the website answered takes nothing. Only the rows of the field that was asked for are written.
    await claim.keep()
    const done = await d.tx(function* (t) {
      const current = yield* t.get<LeadRow>(LEAD_SQL, [leadId, tenantId])
      if (!current) return null
      const now = withRows(db, tenantId, current)
      const still = !rerunRefusal(now) && discoverSite(current.company_domain) === site && (discoverContact(now)?.person?.name ?? null) === named &&
        (!usedReview || hasCurrentReview()) && missingFieldOffers(now).some(o => o.field === field && o.missing)
      if (still) for (const e of fresh) addEnrichment(db, tenantId, leadId, e)
      return { lead: withRows(db, tenantId, current), savedEmail: still && field === 'email' && fresh.length > 0 }
    })
    if (!done) return { status: 'not_found' }
    if (done.savedEmail) await recordPublishedMailRouting(db, { tenantId, jobId: row.scan_job_id, leadIds: [leadId] }, { signal: deps.signal })
    return answer(fieldValue(done.lead, field) ? 'found' : 'nothing_new', done.lead)
  } finally {
    scratch?.close()
    await claim.release().catch(() => { /* an unreleased claim expires on its own */ })
  }
}
