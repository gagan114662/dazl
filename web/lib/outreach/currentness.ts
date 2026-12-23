import type { Db } from '../db/client.ts'
import type Database from 'better-sqlite3'
import { discoverDateHold, profileFitScore } from '../discover/card.ts'
import { eventDateForWindow } from '../discover/timing.ts'
import { requestedEventMissing, type RequestedEventLead } from '../discover/requested-event.ts'
import { hasCompanyFirstBudget } from '../company-first/product-discovery.ts'
import { companyFirstJobWindow, parseWindowDays, windowStatus } from '../scan/window.ts'
import { requiredGateHeld } from '../scan/held-state.ts'
import { uncheckableCause } from '../lead-state.ts'
import { timingProofGap, timingProofGapDb } from '../scan/timing-proof.ts'
// A legacy nearby-year verdict proves no event association. Human confirmation
// remains a user's review choice, not a machine freshness or consent verdict.
// The user's own recency window (#198) is a hard gate on top: a lead whose event date is not inside the window of the
// scan that found it (stale, undated, invalid or future) is research only. Ordinary source or identity review never
// lifts it; only a scan run with a window that covers the date does. An unreadable profile holds too.
export function currentnessHeld(db: Database.Database, tenant: string, lead: string, now: Date = new Date(), gateHeld?: () => boolean): boolean {
 const row=db.prepare("SELECT l.id,l.source_kind,l.human_confirmed_at,l.human_confirmed_from,l.review_reason,l.confidence,l.event_date,l.timing_note,l.signal,l.signal_kind,l.event_date_proof,j.icp,j.query,j.run_budget FROM leads l JOIN scan_jobs j ON j.id=l.scan_job_id WHERE l.id=? AND j.user_id=?").get(lead,tenant) as CurrentnessRow | undefined
 if (row?.source_kind === 'discover') row.qualification = qualificationsFor(db, tenant, [lead]).get(lead) ?? null
 return currentnessHeldFromRow(row, now, gateHeld ?? (() => requiredGateHeld(db, tenant, lead) !== null),
   () => timingProofGap(db, tenant, lead, now) !== null)
}

// qualification: the lead's qualify grade ("MATCH 85/100: ..."), so a profile fit lifts the date hold here exactly as on the card.
type CurrentnessRow = Pick<RequestedEventLead,'signal'|'signal_kind'|'event_date_proof'> & { qualification?:string|null;source_kind:string|null;timing_note:string|null;human_confirmed_at:number|null;human_confirmed_from:string|null;review_reason:string|null;confidence:number|null;event_date:string|null;icp:string|null;query:string|null;run_budget:string|null }

export function currentnessRowsForJob(db: Database.Database, tenant: string, jobId: string, ids: readonly string[]) {
 // JSON object keys are text on both stores; PostgreSQL json_each values are JSON.
 const keys = JSON.stringify(Object.fromEntries(ids.map(id => [id, true])))
 const rows = db.prepare(`SELECT l.id, l.source_kind, l.human_confirmed_at, l.human_confirmed_from, l.review_reason,
   l.confidence, l.event_date, l.timing_note, l.signal, l.signal_kind, l.event_date_proof, j.icp, j.query, j.run_budget
   FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
   WHERE j.user_id = ? AND j.id = ? AND l.id IN (SELECT key FROM json_each(?))`)
   .all(tenant, jobId, keys) as (CurrentnessRow & { id: string })[]
 const grades = rows.some(r => r.source_kind === 'discover') ? qualificationsFor(db, tenant, rows.map(r => r.id)) : new Map<string, string>()
 for (const r of rows) r.qualification = grades.get(r.id) ?? null
 return new Map(rows.map(row => [row.id, row]))
}

// The qualify grade ("MATCH 85/100: ...") per lead. An unreadable enrichment store reads as no grade, which only keeps
// the date hold in place (fail closed) and leaves the crawl-state checks after this one to report it.
export function qualificationsFor(db: Database.Database, tenant: string, ids: readonly string[]): Map<string, string> {
 const out = new Map<string, string>()
 if (!ids.length) return out
 try {
  const keys = JSON.stringify(Object.fromEntries(ids.map(id => [id, true])))
  const rows = db.prepare(`SELECT lead_id, value FROM lead_enrichments
    WHERE tenant_id = ? AND connector = 'discover' AND kind = 'qualification' AND lead_id IN (SELECT key FROM json_each(?))`)
    .all(tenant, keys) as { lead_id: string; value: string | null }[]
  // Keep each lead's best grade (text MAX would rank "MATCH 85" above "MATCH 100").
  const score = (v: string | undefined) => (v ? profileFitScore({ qualification: v }) ?? -1 : -2)
  for (const r of rows) if (r.value && score(r.value) > score(out.get(r.lead_id))) out.set(r.lead_id, r.value)
 } catch { /* no grade */ }
 return out
}

export function currentnessHeldFromRow(
 row: CurrentnessRow | undefined, now: Date, gateHeld: () => boolean, proofHeld: () => boolean,
): boolean {
 if (!row) return false
 // Someone else's customer, a different place, a closed opening: research only, and confirming it does not change that (#352).
 if (uncheckableCause(row.review_reason) || uncheckableCause(row.human_confirmed_from)) return true
 // A MATCH can replace the default reason-date check, never the customer's explicit window (#198).
 if (windowHeld(row, now)) return true
 // A discovery lead needs a dated reason (#2198): the card's own date rule (lib/discover/card.ts discoverDateHold), so no date, an
 // index-only date, a stale or a future date hold drafting and approval exactly where they hold Ready, even on an existing draft.
 if (row.source_kind === 'discover') return discoverDateHold(row, now) !== null
 if (gateHeld()) return true   // a failed REQUIRED gate survives lead / domain confirmation
 // Marked jobs can use only their durable machine proof. Even a review
 // confirmation written by an older release cannot lift this hold or switch
 // the candidate to the legacy research proof fallback.
 if (hasCompanyFirstBudget(row.run_budget)) {
  try { return proofHeld() } catch { return true }
 }
 if (row.human_confirmed_at!==null || row.confidence===null) return false
 // A machine-verified lead with no human review is held unless its durable, versioned timing proof stands right now
 // (#377, lib/scan/timing-proof.ts): proven event day in the window, confirmed domain, named person and published route,
 // all still bound to the recorded proof. Model confidence alone never lifts this hold.
 // (The research engine's proof, the only other way out of this hold, was deleted with that engine: #1393. It ran only with LEAD_ENGINE=research.)
 try { return proofHeld() } catch { return true }   // an unreadable proof store holds
}

// Read alone for the page: a window hold survives the user's own review, so the page must not clear it optimistically.
export function leadWindowHeld(db: Database.Database, tenant: string, lead: string, now: Date = new Date()): boolean {
 const row=db.prepare('SELECT l.event_date,l.source_kind,l.timing_note,l.signal,l.signal_kind,l.event_date_proof,j.icp,j.query,j.run_budget FROM leads l JOIN scan_jobs j ON j.id=l.scan_job_id WHERE l.id=? AND j.user_id=?').get(lead,tenant) as {event_date:string|null;source_kind:string|null;timing_note:string|null;signal:string|null;signal_kind:string|null;event_date_proof:string|null;icp:string|null;query:string|null;run_budget:string|null}|undefined
 return !!row && windowHeld(row, now)
}

// Same range normalizeIcp accepts. Anything else stored (0, negative, fraction, string, object, NaN) is corrupt data,
// never a waiver of the user's window.
const validStoredWindow = (w: unknown): w is number => typeof w === 'number' && Number.isInteger(w) && w >= 1 && w <= 365

// #1592: the same request rule read alone, so a caller can say "no event found" instead of naming a time window nobody set.
export function leadEventMissing(db: Database.Database, tenant: string, lead: string): boolean {
 const row=db.prepare('SELECT l.source_kind,l.signal,l.signal_kind,l.event_date,l.event_date_proof,l.timing_note,j.query FROM leads l JOIN scan_jobs j ON j.id=l.scan_job_id WHERE l.id=? AND j.user_id=?').get(lead,tenant) as RequestedEventLead|undefined
 return !!row && requestedEventMissing(row)
}

// Exported (pure) for reads on the async Db layer, e.g. a campaign page (lib/outreach/campaign-detail.ts, #683): same verdict, no second copy.
// #1592: a discovery lead of a search that asks for a company event is held the same way while it has no proven one: like the window, that
// is the request's own requirement, so neither a good fit nor a person's review lifts it.
export function windowHeld(row: Omit<RequestedEventLead, 'query' | 'event_date'> & { event_date: string | null; timing_note?: string | null; icp: string | null; query: string | null; run_budget?: string | null }, now: Date): boolean {
 const eventDate = eventDateForWindow(row)
 const companyFirst = companyFirstJobWindow(row)
 if (companyFirst) return companyFirst.days === null || windowStatus(eventDate, companyFirst.days, now) !== 'inside'
 if (requestedEventMissing(row)) return true
 let days: number | null = null
 let corrupt = false
 if (row.icp) {
  try {
   const w = (JSON.parse(row.icp) as { window_days?: unknown } | null)?.window_days
   if (validStoredWindow(w)) days = w
   else if (w !== undefined && w !== null) corrupt = true // a window was saved but is unusable
  } catch { return true }
 }
 // Invalid saved window: recover the constraint from the original request text; if that has none, hold (fail closed).
 days ??= parseWindowDays(row.query ?? '')
 if (days === null && corrupt) return true
 return windowStatus(eventDate, days, now) !== 'inside'
}

// Only the marked CSV projection needs this reader. The caller supplies
// the canonical batched required-gate decision for this exact owned job.
export async function markedCurrentnessHeldDb(db:Db,tenant:string,job:string,lead:string,now:Date,requiredHeld:ReadonlySet<string>):Promise<boolean>{
 if(db.kind!=='sqlite'||requiredHeld.has(lead))return true
 const row=await db.get<{review_reason:string|null;human_confirmed_from:string|null;event_date:string|null;icp:string|null;query:string|null;run_budget:string|null}>(
   'SELECT l.review_reason,l.human_confirmed_from,l.event_date,j.icp,j.query,j.run_budget FROM leads l JOIN scan_jobs j ON j.id=l.scan_job_id WHERE l.id=? AND j.id=? AND j.user_id=?',
   [lead,job,tenant])
 return !row||!hasCompanyFirstBudget(row.run_budget)||windowHeld(row,now)||!!uncheckableCause(row.review_reason)||
   !!uncheckableCause(row.human_confirmed_from)||(await timingProofGapDb(db,tenant,lead,now))!==null
}
