// #1040 acceptance 1: Home's "Ready leads" tile - leads found in the last 30 days that are READY by the rule Home's journey
// and the first-run preview already use ("Leads ready", lib/journey.ts previewSplit / heldReason): every hold clear. Each lead
// gets exactly the hold fields GET /api/leads gives it (the same helpers, same arguments): the gate verdict, the time-window
// and currentness holds, the timing-adjusted intent and its enrichments. The checked list also receives the winning ready lead’s summary.
// A company found again by a later scan (seen_before, hidden on Leads by default) or by two scans in the window counts once
// (same domain, falling back to an unambiguous normalised name), and it is ready when any of its leads is;
// test-fixture leads never count. The WHOLE window is judged, newest scan first, up to READY_LEADS_MAX leads per load;
// when that limit (or the store's per-scan read limit) cuts the count, the answer says so (capped) and counts only the
// scans it judged completely, so the page can say "first N leads checked" and "N or more" instead of a wrong total.
// On the scan store's synchronous handle, like GET /api/leads whose helpers it reuses (lib/db/pg-port-status.ts lists it).
import type Database from 'better-sqlite3'
import { getScanDb } from '@/lib/scan/service'
import { LEAD_RANK_ORDER } from '@/lib/scan/store'
import { homeHoldBatch, type HomeLead } from '@/lib/outreach/lead-hold'
import { AMBIGUOUS_COMPANY, CompanyIdentities } from '@/lib/scan/company-identity'
import { companyKey } from '@/lib/scan/evidence'
import { RESULTS_WINDOW_DAYS } from '@/lib/outreach/home-results'
import { companyFirstShown, gateHoldReason, heldByChecksOf } from '@/lib/outreach/campaigns'
import { discoverContact, discoverProviderEmail, discoverProviderNote, emailOnCompanySite, isDiscoverLead, discoverHeat } from '@/lib/discover/card'
import { buyerRolesOf, leadPerson } from '@/lib/people/lead-person'
import { identityOf } from '@/lib/scan/opportunity'
import { recordedDeliverability } from '@/lib/outreach/contact-route'
import { restrictedContactFromRows } from '@/lib/outreach/contact-purpose-db'
import { recipientAllowed } from '@/lib/outreach/service'
import { OPTED_OUT_SCOPE } from '@/lib/outreach/opt-out-scope'
import { hasCompanyFirstBudget } from '@/lib/company-first/product-discovery'
import { eventDayVerified } from '@/lib/scan/scoreboard'

export const READY_LEADS_MAX = 600    // leads judged per Home load
export const SCAN_READ_MAX = 500      // listLeads' own ceiling per scan

// companies: every company judged, in the order met, with its verdict - what the breakdown lines and the tile open
// (/app/leads/checked lists exactly these rows, so a line's number is the number of rows its link shows).
export interface ReadyCompany { lead_id: string; company: string; job_id: string; ready: boolean; reason: string; heat?: 'HOT' | 'READY' | null; details?: ReadyLeadDetails }
interface ReadyLeadDetails {
  signal: string | null
  event_date: string | null
  day_verified: boolean
  contact_name: string | null
  contact_title: string | null
  email: string | null
  email_routing_only?: true
  company_inbox?: true
  // the paid lookup found the address and no page printed it: what the list says beside it
  email_note?: string
  // #1833: the address exists but its recorded deliverability verdict is rejected / no_mx — the row says so
  // instead of showing the address as usable (approval and drafting already refuse it).
  email_undeliverable?: boolean
}

function detailsOf(
  db: Database.Database, tenantId: string,
  lead: HomeLead, batch: Awaited<ReturnType<typeof homeHoldBatch>>,
  buyerRoles: string, at: Date,
): ReadyLeadDetails {
  const rows = lead.enrichments ?? []
  const discover = isDiscoverLead(lead)
  const contact = discoverContact(lead)
  const mailbox = batch.mailboxes.get(lead.id)
  const person = discover ? contact?.person : leadPerson(rows, buyerRoles, at.getTime(), mailbox ? mailbox.website.identity() : identityOf(lead, rows))
  let email: string | null = null
  let emailUndeliverable = false
  let routingOnly = false
  if (batch.reviews) {
    try {
      const context = batch.reviews.get(lead.id)?.contactContext ?? null
      const published = contact?.email
      const address = discover
        ? published && emailOnCompanySite(published.address, published.source, lead.company_domain) ? published.address : null
        : mailbox?.email ?? null
      const verdict = address ? recordedDeliverability(address, rows)?.verdict : undefined
      if (verdict === 'rejected' || verdict === 'no_mx') emailUndeliverable = true
      else if (address && recipientAllowed(db, tenantId, address)
        && !restrictedContactFromRows(lead, address, () => context, () => rows.filter(e => e.connector === 'sitecrawl' && e.kind === 'email'))) {
        email = address
        routingOnly = verdict === 'mx_found'
      }
    } catch { /* Keep the ready details available if the address cannot be checked. */ }
  }
  const note = discover && email && discoverProviderEmail(lead)?.address === email ? discoverProviderNote(lead) : null
  return {
    signal: lead.signal || null,
    event_date: lead.event_date,
    day_verified: eventDayVerified(lead, { now: at }),
    contact_name: person?.name ?? null,
    contact_title: person?.title || null,
    email,
    ...(routingOnly ? { email_routing_only: true as const } : {}),
    ...(email && contact?.companyInbox ? { company_inbox: true as const } : {}),
    ...(note ? { email_note: note } : {}),
    ...(emailUndeliverable ? { email_undeliverable: true } : {}),
  }
}
// Suppression is checked only for the winning contacts, in one scoped read.
// Never expose an unchecked email, even when the suppression store is unavailable.
function hideSuppressed(db: Database.Database, tenant: string, companies: ReadyCompany[]) {
  const addresses = new Set(companies.flatMap(c => c.details?.email ? [c.details.email.trim().toLowerCase()] : []))
  if (!addresses.size) return
  let blocked: Set<string>
  try {
    const rows = db.prepare(`SELECT email FROM suppressions WHERE ${OPTED_OUT_SCOPE} AND email IN (${[...addresses].map(() => '?').join(',')})`)
      .all(tenant, ...addresses) as { email: string }[]
    blocked = new Set(rows.map(r => r.email))
  } catch { blocked = addresses }
  for (const c of companies) if (c.details?.email && blocked.has(c.details.email.trim().toLowerCase())) c.details.email = null
}

const VISIBLE = `l.created_at >= ? AND (l.fit IS NULL OR l.fit > 1 OR l.source_kind = 'discover')
  AND l.quarantined_at IS NULL AND COALESCE(l.source_kind, '') <> 'test' AND COALESCE(l.seen_before, 0) = 0`

// Keep only the keys needed to recognise an already-ready company. Apply
// listLeads' limit before Home's visibility filters, even for a hidden row.
function homeIndex(db: Database.Database, tenant: string, jobs: { id: string }[], since: number, perScan: number) {
  type Key = { id: string; scan_job_id: string; company: string; company_domain: string | null }
  const groups = new Map<string, Key[]>()
  if (!jobs.length || !perScan) return groups
  const keys = JSON.stringify(Object.fromEntries(jobs.map(j => [j.id, true])))
  const leads = db.prepare(`SELECT id, scan_job_id, company, company_domain FROM (
      SELECT l.id, l.scan_job_id, l.company, l.company_domain, (${VISIBLE}) AS eligible,
        ROW_NUMBER() OVER (PARTITION BY l.scan_job_id ORDER BY ${LEAD_RANK_ORDER}) AS rank_in_scan
      FROM leads l JOIN scan_jobs j ON j.id=l.scan_job_id
      WHERE j.user_id=? AND l.scan_job_id IN (SELECT key FROM json_each(?))
    ) ranked WHERE eligible AND rank_in_scan <= ? ORDER BY scan_job_id, rank_in_scan`).all(since, tenant, keys, perScan) as Key[]
  for (const row of leads) {
    const group = groups.get(row.scan_job_id)
    if (group) group.push(row)
    else groups.set(row.scan_job_id, [row])
  }
  return groups
}

// held: why the other judged companies are not ready (lib/journey.ts heldReason's own words), largest first; job_id = the
// one scan holding them all, or null when they are in several (scans says how many). judged = ready + every held count.
// capped: a limit cut the count, so ready and held are lower bounds; leads_checked says how many leads were judged, and
// scans_checked counts only scans judged completely.
export interface HomeReady {
  window_days: number; ready: number; judged: number; scans_checked: number; scans_in_window: number
  capped: boolean; leads_checked: number; leads_in_window: number
  scans: { job_id: string; ready: number }[]
  held: { reason: string; count: number; job_id: string | null; scans: number }[]
  companies: ReadyCompany[]
}

export async function homeReady(tenantId: string, now: number = Math.floor(Date.now() / 1000), limits: { maxLeads?: number; perScan?: number } = {}): Promise<HomeReady> {
  const maxLeads = limits.maxLeads ?? READY_LEADS_MAX, perScan = Math.min(limits.perScan ?? SCAN_READ_MAX, SCAN_READ_MAX)
  const since = now - RESULTS_WINDOW_DAYS * 86400, at = new Date(now * 1000)
  const db = getScanDb()
  // The tenant's own scans (never test-only runs) holding leads the tile can judge - found in the window, shown on Leads
  // (not a poor fit; #1620: a new-engine lead whatever its fit, as every other page counts it), not rejected, not a fixture, not seen before - by their newest such lead, with how many each holds.
  const jobs = db.prepare(`SELECT j.id, j.run_budget, j.status, j.enrich_started_at, j.enrich_finished_at, MAX(l.created_at) AS last, COUNT(*) AS n FROM scan_jobs j JOIN leads l ON l.scan_job_id = j.id
    WHERE j.user_id = ? AND ${VISIBLE} AND NOT (j.industry = 'test only' AND j.location = 'test only')
    GROUP BY j.id ORDER BY last DESC, j.id DESC`).all(tenantId, since) as { id: string; n: number; run_budget: string | null; status: string; enrich_started_at: number | null; enrich_finished_at: number | null }[]
  const index = homeIndex(db, tenantId, jobs, since, perScan)
  const ordered = jobs.flatMap(j => (index.get(j.id) ?? []).map(l => l.id))
  const roles = new Map<string, string>()
  let offset = 0, batch: Awaited<ReturnType<typeof homeHoldBatch>> | undefined
  // One verdict per COMPANY, matched the way "seen before" matches (lib/scan/store.ts markSeenBefore): the same domain, or
  // an unambiguous normalised name when a domain is missing. READY wins: a company is ready when any of its judged leads is ready (that lead shows ready
  // on its scan's Leads page); otherwise it is held for the reason of the first lead met (newest scan first).
  const identities = new CompanyIdentities(), byKey = new Map<string, ReadyCompany>()
  let checked = 0, judgedLeads = 0, capped = false
  const names = new Map<string, string>()   // #1181: normalise each repeated company name once
  scan: for (const j of jobs) {
    const { id, n } = j
    const leads = index.get(id) ?? []
    let whole = leads.length >= Number(n)   // the store may have cut off visible leads
    let shown: Awaited<ReturnType<typeof companyFirstShown>> | undefined
    for (const row of leads) {
      const position = offset++
      const name = row.company ?? ''
      let nameKey = names.get(name)
      if (nameKey === undefined) names.set(name, nameKey = companyKey(name))
      const key = identities.observe(nameKey, row.company_domain, row.id)
      let v = byKey.get(key)
      if (v?.ready) continue
      if (judgedLeads >= maxLeads) { capped = true; whole = false; break }
      if (!batch?.byId.has(row.id)) {
        const ids = ordered.slice(position, position + Math.min(300, maxLeads - judgedLeads))
        batch = await homeHoldBatch(db, tenantId, ids, at)
      }
      const l = batch.byId.get(row.id)
      if (!l || l.scan_job_id !== id) throw new Error('home_lead_changed')
      judgedLeads++
      // #1062: only consult the final checks for scans actually reached.
      if (!shown && hasCompanyFirstBudget(j.run_budget)) shown = await companyFirstShown(db, tenantId, [j], at)
      const why = shown && heldByChecksOf(j, shown)(l.id) ? gateHoldReason(j, shown) : batch.why(l)
      if (!v) { v = { lead_id: l.id, company: l.company || 'Unnamed company', job_id: id, ready: !why, reason: why ?? '' } }
      else if (!why) { v.ready = true; v.reason = ''; v.job_id = id; v.lead_id = l.id; v.company = l.company || v.company }   // held in a newer scan, ready in this one: ready wins
      if (!why) {
        if (!roles.has(id)) roles.set(id, buyerRolesOf(l.icp))
        v.details = detailsOf(db, tenantId, l, batch, roles.get(id)!, at)
        v.heat = discoverHeat(l, at)
      }
      byKey.set(key, v)
    }
    if (whole) checked++; else capped = true
    if (judgedLeads >= maxLeads && capped) break scan
  }
  const companies = identities.verdicts(byKey, ({ lead_id, company, job_id }) =>
    ({ lead_id, company, job_id, ready: false, reason: AMBIGUOUS_COMPANY }))
  hideSuppressed(db, tenantId, companies)
  const scans = new Map<string, number>(), held = new Map<string, { count: number; jobs: Set<string> }>()
  for (const v of companies) {
    if (v.ready) { scans.set(v.job_id, (scans.get(v.job_id) ?? 0) + 1); continue }
    const h = held.get(v.reason) ?? { count: 0, jobs: new Set<string>() }
    h.count++; h.jobs.add(v.job_id); held.set(v.reason, h)
  }
  const heldList = [...held].map(([reason, h]) => ({ reason, count: h.count, job_id: h.jobs.size === 1 ? [...h.jobs][0] : null, scans: h.jobs.size }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
  const ready = companies.filter(v => v.ready).length
  return { window_days: RESULTS_WINDOW_DAYS, ready, judged: companies.length, scans_checked: checked, scans_in_window: jobs.length, capped,
    leads_checked: judgedLeads, leads_in_window: jobs.reduce((a, j) => a + Number(j.n), 0),
    scans: [...scans].map(([job_id, n]) => ({ job_id, ready: n })), held: heldList, companies: companies.sort((a,b) => (a.heat === 'HOT' ? 0 : a.ready ? 1 : 2) - (b.heat === 'HOT' ? 0 : b.ready ? 1 : 2)) }
}
