// #1040: what the last 30 days produced, for Home - from stored rows only (no new tracking), one tenant, on the async Db
// layer (SQLite and Postgres). Counts, with one rule each so the by-signal table adds up to the tiles:
//  - new leads: leads found in the window (by the scan's own row, scan_jobs.user_id = tenant), not rejected;
//  - contacted: first-touch emails SENT in the window (outreach_messages.status 'sent', never test sends, never to a test-fixture
//    lead: the verification fixture records a 'sent' message without the test flag);
//  - replied: reply THREADS (the rows the Inbox lists for the tile's link) holding a person-written reply to one of those
//    sent messages (a reply matched to the message,
//    inbound_messages.outreach_message_id, classified positive / negative / other / opt_out / uncertain - never an
//    auto-reply or any bounce notice);
//  - interested: of those, the ones with a reply thread whose deciding reply is positive - the Inbox's rule
//    (lib/outreach/inbox.ts): per Gmail thread, the newest message that is not an auto-reply or soft bounce, so "yes"
//    then "no" (or a delivery notice in the same thread) is not interested, and a notice in a thread of its own does not
//    undo the yes. The tile's Inbox link (?class=positive&sent_since=<window start>) lists exactly those threads
//    (lib/outreach/inbox.ts sentSince): the same window, never test sends or sends to a test-fixture lead.
// New leads are the ones the Leads list shows: not rejected, not hidden as a poor fit (fit <= 1; lib/play-mail.ts
// VISIBLE_LEAD), not test fixtures (lib/scan/store.ts and store-db.ts list reads leave out source_kind 'test').
// The latest replies are replies to those same messages (sent in the window), so the list never shows a reply the tiles
// do not count. A sent message whose lead row is gone still counts, under no signal type.
// Per signal type, each lead counts under the kind its lead panel names (lib/scan/why-now.ts whyNowKind: its stored type, else
// what its proof page and signal line show) or, with none, under its channel (leads.source_kind, "Company match (signal type not
// graded)"); "No signal type" = a lead with neither, or a message whose lead is gone or another tenant's. So a reply is counted
// once, under the lead its message went to: the table's replied column always sums to the Replied tile.
// "Ready" leads are not counted here: that verdict needs the per-request gate checks of the Leads page (the draft guard,
// the time window, timing), so Home says "new leads" and links to Leads, never a "ready" number it cannot back.
import type { Db } from '../db/client.ts'
import { NOT_A_PERSON, PERSON_REPLY as PERSON_REPLY_CLASSES, sqlList } from './needs-owner.ts'
import { hasCompanyFirstBudget } from '../company-first/product-discovery.ts'
import { companyKey } from '../scan/evidence.ts'
import { companyFirstShownDb, heldByChecksOf, type ShownJob } from './campaigns.ts'
import { whyNowKind } from '../scan/why-now.ts'

export const RESULTS_WINDOW_DAYS = 30
const PERSON_REPLY: readonly string[] = PERSON_REPLY_CLASSES
// The Inbox's deciding reply (lib/outreach/inbox.ts): the newest message that is not a machine's (NOT_A_PERSON)
const MACHINE = sqlList(NOT_A_PERSON)
// A message's lead labels it only when the lead's scan is the same tenant's (outreach_messages.lead_id has no tenant
// binding): another workspace's lead never lends its company or signal type; that message counts under no type.
const OWN_LEAD = 'EXISTS (SELECT 1 FROM scan_jobs lj WHERE lj.id = l.scan_job_id AND lj.user_id = m.tenant_id)'
// A by-signal row's whole input: the lead fields whyNowKind reads and the lead's channel. The grouped reads group by all of them.
type KindRow = { kind: string | null; src: string | null; signal: string | null; source_url: string | null; proof: string | null }
const KIND_COLUMNS = 'l.signal_kind AS kind, l.source_kind AS src, l.signal AS signal, l.source_url AS source_url, l.event_date_proof AS proof'
const KIND_GROUP = 'l.signal_kind, l.source_kind, l.signal, l.source_url, l.event_date_proof'
const KIND_KEYS = 'kind, src, signal, source_url, proof'

export interface HomeResults {
  window_days: number
  since: number
  // false: Gmail reply reading is off, so a missing reply is unobserved: replied / interested are null (unknown), not 0
  reply_reading: boolean
  tiles: { leads: number; contacted: number; replied: number | null; interested: number | null }
  // signal: the lead panel's kind label ('Hiring'), a channel id ('source:discover') or 'unknown'; signalLabel words each
  by_signal: { signal: string; leads: number; contacted: number; replied: number | null; interested: number | null }[]
  // #1772: the by-signal Leads total counts lead rows; the rest of the app talks in companies. companies = distinct
  // companyKey values among the same shown leads (the key people-search and home-ready count with, lib/scan/evidence.ts),
  // so the numbers agree; unnamed_leads = shown leads with no company name, not attributed to any company.
  companies: number
  unnamed_leads: number
  latest_leads: { id: string; company: string; signal: string; job_id: string; created_at: number }[]
  latest_replies: { thread_id: string; company: string; classification: string; received_at: number }[]
}

export async function homeResults(db: Db, tenantId: string, now: number = Math.floor(Date.now() / 1000), replyReading = true): Promise<HomeResults> {
  const since = now - RESULTS_WINDOW_DAYS * 86400
  const marks = PERSON_REPLY.map(() => '?').join(', ')
  // leads found in the window, by type (the tenant's own scans only)
  // #1062: ONE read of the window's leads with their scan's budget, status and enrichment marks. It feeds the company-first gate, the tile,
  // the by-signal rows and Latest leads, so no second read can disagree with it. A company-first scan's leads are leads only where its final
  // checks let them through (companyFirstResults, the run page's own gate); the rest are held candidates, never "new leads" or "latest
  // leads". Fails closed: a store without the company-first reader (Postgres today: lib/db/client.ts has it on SQLite only) shows none of a
  // company-first scan's leads, as its run page does not either.
  const windowLeads = await db.all<{ id: string; job_id: string; company: string | null; company_domain: string | null; created_at: number | string } & KindRow & Omit<ShownJob, 'id'>>(
    `SELECT l.id, l.scan_job_id AS job_id, ${KIND_COLUMNS}, l.company, l.company_domain, l.created_at,
       j.run_budget, j.status, j.enrich_started_at, j.enrich_finished_at FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id
     WHERE j.user_id = ? AND l.created_at >= ? AND l.quarantined_at IS NULL AND (l.fit IS NULL OR l.fit > 1) AND (l.source_kind IS NULL OR l.source_kind <> 'test')
     ORDER BY l.created_at DESC, l.id DESC`, [tenantId, since])
  const cfJobs = new Map<string, ShownJob>()
  for (const l of windowLeads) if (!cfJobs.has(l.job_id) && hasCompanyFirstBudget(l.run_budget))
    cfJobs.set(l.job_id, { id: l.job_id, run_budget: l.run_budget, status: l.status, enrich_started_at: l.enrich_started_at, enrich_finished_at: l.enrich_finished_at })
  const shown = cfJobs.size ? await companyFirstShownDb(db, tenantId, [...cfJobs.values()], new Date(now * 1000)) : new Map()
  const gated = new Map([...cfJobs.values()].map(j => [j.id, heldByChecksOf(j, shown)]))
  const leadsShown = windowLeads.filter(l => !gated.get(l.job_id)?.(l.id))
  // first-touch emails sent in the window, by the lead's type
  const sentRows = await db.all<KindRow & { sent: number | string }>(
    `SELECT ${KIND_COLUMNS}, COUNT(*) AS sent
     FROM outreach_messages m LEFT JOIN leads l ON l.id = m.lead_id AND ${OWN_LEAD}
     WHERE m.tenant_id = ? AND m.status = 'sent' AND m.sent_at >= ? AND COALESCE(m.test, 0) = 0 AND (l.source_kind IS NULL OR l.source_kind <> 'test')
     GROUP BY ${KIND_GROUP}`, [tenantId, since])
  // Replied and Interested count reply THREADS, one row each, exactly the rows the Inbox lists for ?sent_since (lib/outreach/
  // inbox.ts): a Gmail thread holding a person-written reply to one of those sends. Two sends can share a thread (#1065) and
  // one send can be answered in two; either way tile = rows. Each thread counts once, under the lead of its earliest counted
  // send (rn = 1), so the by-signal column still adds up to the tile. Interested = the thread's deciding reply is positive.
  const replyRows = await db.all<KindRow & { replied: number | string; interested: number | string | null }>(
    `SELECT ${KIND_KEYS}, COUNT(*) AS replied, SUM(interested) AS interested FROM (
       SELECT ${KIND_COLUMNS},
         ROW_NUMBER() OVER (PARTITION BY r.thread_id ORDER BY m.sent_at, m.id, r.received_at, r.gmail_id) AS rn,
         CASE WHEN (SELECT d.classification FROM inbound_messages d WHERE d.tenant_id = r.tenant_id AND d.thread_id = r.thread_id AND d.classification NOT IN ${MACHINE}
                    ORDER BY d.received_at DESC, d.gmail_id DESC LIMIT 1) = 'positive' THEN 1 ELSE 0 END AS interested
       FROM inbound_messages r JOIN outreach_messages m ON m.id = r.outreach_message_id AND m.tenant_id = r.tenant_id
       LEFT JOIN leads l ON l.id = m.lead_id AND ${OWN_LEAD}
       WHERE r.tenant_id = ? AND r.classification IN (${marks}) AND m.status = 'sent' AND m.sent_at >= ? AND COALESCE(m.test, 0) = 0
         AND (l.source_kind IS NULL OR l.source_kind <> 'test')
     ) x WHERE rn = 1 GROUP BY ${KIND_KEYS}`, [tenantId, ...PERSON_REPLY, since])
  // #1040: a lead's row is the kind its lead panel names. A lead with no kind (no stored type, and neither its proof page nor its
  // signal line shows one) is counted under the channel that produced it ("source:<kind>"), never under a type it was not given.
  // 'unknown': a lead with neither (older rows), or a message whose lead is gone or another tenant's.
  const kind = (r: KindRow) => whyNowKind({ signal: r.signal ?? '', source_url: r.source_url ?? '', signal_kind: r.kind, event_date_proof: r.proof })
    ?? (r.src ? `source:${r.src}` : 'unknown')
  const by = new Map<string, { signal: string; leads: number; contacted: number; replied: number; interested: number }>()
  const row = (k: string) => { let r = by.get(k); if (!r) { r = { signal: k, leads: 0, contacted: 0, replied: 0, interested: 0 }; by.set(k, r) } return r }
  for (const l of leadsShown) row(kind(l)).leads += 1
  for (const r of sentRows) row(kind(r)).contacted += Number(r.sent)
  for (const r of replyRows) {
    const signal = row(kind(r))
    signal.replied += Number(r.replied)
    signal.interested += Number(r.interested ?? 0)
  }
  const by_signal = [...by.values()].sort((a, b) => b.replied - a.replied || b.contacted - a.contacted || b.leads - a.leads || a.signal.localeCompare(b.signal))
  // #1772: ONE company identity everywhere, home-ready's rule (lib/outreach/home-ready.ts): a lead's company keys
  // are its domain and its normalised name. (Name-key-only counting split one company under two name variants
  // sharing a domain - 72 here against 71 in the funnel and on the Leads checked page.) Two leads are the same
  // company when they share a name key, or when they share a domain AND their names are compatible: one name
  // key empty (the name is only legal-form words, e.g. 'LLC' on the company's own domain, so the domain is the
  // identity), or one normalised name a prefix of the other (name variants of one company). Two fully distinct
  // names on one shared domain (a platform or group domain recorded for both) stay two companies. A lead with
  // no name and no domain is not a company at all: it is counted in unnamed_leads only. #1760: a name whose
  // companyKey is empty still names a company, keyed on the trimmed lowercased name.
  let unnamed_leads = 0
  const parent: number[] = []
  const root = (g: number): number => { while (parent[g] !== g) { parent[g] = parent[parent[g]]; g = parent[g] } return g }
  const union = (a: number, b: number) => { const ra = root(a), rb = root(b); if (ra !== rb) parent[rb] = ra }
  const entries: { key: string; nameKey: string; domain: string }[] = []
  for (const l of leadsShown) {
    const name = (l.company ?? '').trim()
    if (!name && !l.company_domain) { unnamed_leads += 1; continue }
    const nameKey = name ? companyKey(name) : ''
    const key = nameKey || name.toLowerCase()
    if (!key && !l.company_domain) { unnamed_leads += 1; continue }
    entries.push({ key, nameKey, domain: (l.company_domain ?? '').trim().toLowerCase() })
    parent.push(entries.length - 1)
  }
  const byName = new Map<string, number>(), byDomain = new Map<string, number[]>()
  entries.forEach((e, i) => {
    if (e.key) { const g = byName.get(e.key); if (g === undefined) byName.set(e.key, i); else union(i, g) }
    if (e.domain) { const arr = byDomain.get(e.domain) ?? []; arr.push(i); byDomain.set(e.domain, arr) }
  })
  const compatible = (a: { nameKey: string }, b: { nameKey: string }) => !a.nameKey || !b.nameKey || a.nameKey.startsWith(b.nameKey) || b.nameKey.startsWith(a.nameKey)
  for (const arr of byDomain.values()) for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) if (compatible(entries[arr[i]], entries[arr[j]])) union(arr[i], arr[j])
  const companies = new Set(entries.map((_, i) => root(i))).size
  const sum = (k: 'leads' | 'contacted' | 'replied' | 'interested') => by_signal.reduce((n, r) => n + r[k], 0)
  const latest_leads = leadsShown.slice(0, 5)
    .map(r => ({ id: r.id, company: r.company || 'Unnamed company', signal: r.signal || '', job_id: r.job_id, created_at: Number(r.created_at) }))
  const latest_replies = (await db.all<{ thread_id: string; company: string | null; classification: string; received_at: number | string }>(
    `SELECT r.thread_id, l.company, r.classification, r.received_at FROM inbound_messages r
     JOIN outreach_messages m ON m.id = r.outreach_message_id AND m.tenant_id = r.tenant_id LEFT JOIN leads l ON l.id = m.lead_id AND ${OWN_LEAD}
     WHERE r.tenant_id = ? AND r.classification IN (${marks}) AND m.status = 'sent' AND m.sent_at >= ? AND COALESCE(m.test, 0) = 0 AND (l.source_kind IS NULL OR l.source_kind <> 'test')
     ORDER BY r.received_at DESC, r.gmail_id DESC LIMIT 5`, [tenantId, ...PERSON_REPLY, since]))
    .map(r => ({ thread_id: r.thread_id, company: r.company || 'Unknown company', classification: r.classification, received_at: Number(r.received_at) }))
  const tiles = { leads: sum('leads'), contacted: sum('contacted'), replied: sum('replied') as number | null, interested: sum('interested') as number | null }
  // reading off: replies to what was sent are unobserved (nothing sent: zero is still certain); the replies already
  // stored stay listed as what was seen
  if (!replyReading && tiles.contacted > 0) {
    tiles.replied = null; tiles.interested = null
    return { window_days: RESULTS_WINDOW_DAYS, since, reply_reading: false, tiles, by_signal: by_signal.map(s => ({ ...s, replied: s.contacted > 0 ? null : 0, interested: s.contacted > 0 ? null : 0 })), companies, unnamed_leads, latest_leads, latest_replies }
  }
  return { window_days: RESULTS_WINDOW_DAYS, since, reply_reading: replyReading, tiles, by_signal, companies, unnamed_leads, latest_leads, latest_replies }
}

// signalLabel lives in ./signal-label.ts (browser-safe: Home's client imports it; this module reads the scan store's gate).
export { signalLabel, bySignalFootnote } from './signal-label.ts'
