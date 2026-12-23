// Reads the discovery leads of some searches and gives each its ONE state (lib/discover/card.ts discoverState). This is the only place
// the server-side counters (the Leads header, past scans, the Campaigns list, a campaign's page) get a discovery lead's state from, so
// they cannot disagree (#1238, #684, #1062). Read-only and workspace-scoped: only the signed-in workspace's own searches and rows.
// On the Db layer (SQLite or Postgres). A caller still on the synchronous store runs discoverStoredSql itself and hands the rows over.
import type { Db } from '../db/client.ts'
import { windowHeld } from '../outreach/currentness.ts'
import { discoverCounts, discoverPublicBodyHeld, discoverState, type DiscoverCounts, type DiscoverState, type DiscoverStateLead } from './card.ts'

// The columns of a lead its state is read from, for a caller that reads the workspace's own lead rows itself (aliased `l`). The
// caller selects its search's columns beside them: j.query, j.icp, j.run_budget, and j.offer and j.seller for the public-body rule
// (card.ts discoverPublicBodyHeld). Without them that rule can only hold more public bodies, never fewer.
export const DISCOVER_LEAD_COLUMNS = 'l.name, l.company, l.company_domain, l.event_date, l.timing_note, l.fit, l.intent, l.source_kind, l.why, l.signal, l.signal_kind, l.event_date_proof'
export type DiscoverLeadRow = { query?: string | null; offer?: string | null; seller?: string | null; company?: string | null; icp?: string | null; run_budget?: string | null; window_held?: boolean | null; id: string; scan_job_id: string; name: string | null; company_domain: string | null; review_reason: string | null; human_confirmed_from?: string | null; event_date: string | null; timing_note?: string | null; fit: number | null; intent: number | null; quarantined_at: number | null; source_kind?: string | null; why?: string | null; signal?: string | null; signal_kind?: string | null; event_date_proof?: string | null }
export type DiscoverStoredRow = { lead_id: string; kind: string; connector: string; value: string; label: string | null; source_url: string | null; retrieved_at?: number | null; suppressed?: number | null }
const marks = (n: number) => Array.from({ length: n }, () => '?').join(',')
const leadRowsSql = (where: string) => `SELECT l.id, l.scan_job_id, l.review_reason, l.human_confirmed_from, l.quarantined_at, j.query, j.icp, j.run_budget, j.offer, j.seller, ${DISCOVER_LEAD_COLUMNS}
  FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = ? WHERE ${where} AND l.source_kind = 'discover'`
const leadsSql = (n: number) => leadRowsSql(`l.scan_job_id IN (${marks(n)})`)
// One discovery lead's row, for a caller on the synchronous store. Parameters: the workspace, then the lead id.
export const discoverLeadSql = leadRowsSql('l.id = ?')
// The rows the run stored for the leads of n searches (the person, the address, the profile, the qualify grade), oldest first: the
// order the card and the draft check read them in. Parameters: the workspace, the workspace again, then the n search ids.
// The qualify grade ('qualification', "MATCH 85/100: <quote>") is read here so a profile fit (lib/discover/card.ts discoverDateHold)
// counts as Ready in the header and campaign counts exactly as it does on the lead's own card; without it the counts held every
// undated MATCH 80+ lead in Research while its card said Ready (prod search 2026-12-15, Halifax dental clinics).
const storedRowsSql = (where: string) => `SELECT e.lead_id, e.kind, e.connector, e.value, e.label, e.source_url, e.retrieved_at,
    CASE WHEN e.kind = 'email' AND EXISTS (SELECT 1 FROM suppressions s WHERE s.email = LOWER(TRIM(e.value))
      AND (s.tenant_id = e.tenant_id OR s.reason = 'unsubscribe')) THEN 1 ELSE 0 END AS suppressed
  FROM lead_enrichments e JOIN leads l ON l.id = e.lead_id
  JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = ?
  WHERE e.tenant_id = ? AND ${where} AND l.source_kind = 'discover'
  AND ((e.connector = 'discover' AND e.kind IN ('person', 'email', 'linkedin', 'request_reply', 'qualification')) OR e.kind = 'deliverability')
  AND e.value != '' ORDER BY e.retrieved_at, e.id`
export const discoverStoredSql = (n: number) => storedRowsSql(`l.scan_job_id IN (${marks(n)})`)
// The same rows for one lead. Parameters: the workspace, the workspace again, then the lead id.
export const discoverStoredLeadSql = storedRowsSql('l.id = ?')
// A store that predates the table simply has no stored rows.
export const discoverNoTable = (e: unknown): DiscoverStoredRow[] => { if (/no such table|does not exist/i.test(String((e as Error)?.message))) return []; throw e }

// lead id -> state, per search. A search with no discovery lead has no entry. Rows that are not discovery leads are ignored.
export type DiscoverStates = Map<string, Map<string, DiscoverState>>
type StateOf = (lead: DiscoverStateLead) => DiscoverState
export function discoverStatesFromRows(rows: DiscoverLeadRow[], stored: DiscoverStoredRow[], now = new Date(), stateOf: StateOf = discoverState): DiscoverStates {
  const byLead = new Map<string, DiscoverStoredRow[]>()
  for (const r of stored) byLead.set(r.lead_id, [...(byLead.get(r.lead_id) ?? []), r])
  const out: DiscoverStates = new Map()
  for (const l of rows) {
    if (l.source_kind !== 'discover') continue
    const job = out.get(l.scan_job_id) ?? new Map<string, DiscoverState>()
    // Read the window from the same owned search as the lead. MATCH never overrides it.
    const window_held = l.window_held || windowHeld({ ...l, query: l.query ?? null, icp: l.icp ?? null }, now)
    const enrichments = byLead.get(l.id) ?? []
    // gate_held: the required check of the older engine never applies to a discovery lead (lib/scan/held-state.ts answers null for one)
    job.set(l.id, stateOf({ ...l, window_held, gate_held: false, public_body_held: discoverPublicBodyHeld({ ...l, enrichments }, l), enrichments }))
    out.set(l.scan_job_id, job)
  }
  return out
}
// For a caller that has already read the lead rows: one more read, and none when no row is a discovery lead.
export async function discoverStatesOfDb(db: Db, tenantId: string, rows: DiscoverLeadRow[], now = new Date(), stateOf: StateOf = discoverState): Promise<DiscoverStates> {
  const jobIds = [...new Set(rows.filter(r => r.source_kind === 'discover').map(r => r.scan_job_id))]
  if (!jobIds.length) return new Map()
  let stored: DiscoverStoredRow[]
  try { stored = await db.all<DiscoverStoredRow>(discoverStoredSql(jobIds.length), [tenantId, tenantId, ...jobIds]) } catch (e) { stored = discoverNoTable(e) }
  return discoverStatesFromRows(rows, stored, now, stateOf)
}
export async function discoverStatesForDb(db: Db, tenantId: string, jobIds: string[], now = new Date(), stateOf: StateOf = discoverState): Promise<DiscoverStates> {
  if (!jobIds.length) return new Map()
  return discoverStatesOfDb(db, tenantId, await db.all<DiscoverLeadRow>(leadsSql(jobIds.length), [tenantId, ...jobIds]), now, stateOf)
}
// One search's counts; null when it has no discovery lead (an older search keeps its own counts). A running scan's own stops (its
// second search round and its company-list research) pass discoverStateBeforeRouting (lib/discover/card.ts); every count a person
// sees keeps the default.
export async function discoverJobCounts(db: Db, tenantId: string, jobId: string, stateOf: StateOf = discoverState): Promise<DiscoverCounts | null> {
  const s = (await discoverStatesForDb(db, tenantId, [jobId], new Date(), stateOf)).get(jobId)
  return s ? discoverCounts(s.values()) : null
}
