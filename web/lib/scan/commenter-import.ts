// Commenter import (Pro only). The user pastes LinkedIn profile URLs - or uploads a CSV
// with name/title/company/profile-URL columns - for people who engaged with a post, and
// each row becomes a lead written straight from the row. No scraping by design:
//  - only linkedin.com/in/<slug> profile URLs are accepted; every other LinkedIn path is
//    rejected at import;
//  - the profile URL is stored as provenance and is NEVER fetched - the import runs no
//    LLM, no web research, and the contact crawl skips the evidence fetch for these leads
//    (it probes name-derived company domains instead, robots-respecting as always);
//  - names derived from a URL slug are labeled 'derived' - a guess, not profile data.
// One batch = one scan_job (the leads' owner row), no LLM, no TinyFish, no scan quota.
// Enrichment is company-level and free-or-BYOK only: Apollo/PDL org lookup on the
// tenant's own key (1 credit per distinct company, capped), people lookup (no emails),
// contact-page crawl, and SEC/job-board signals.
import { randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Db } from '../db/client.ts'
import { migrateInsertionOrder } from '../db/insertion-order.ts'
import { addEnrichment, audit, auditReleaseUnsent, auditSettleClaim, auditTryReserve, getEnabledCredential } from '../connectors/store.ts'
import { paidVendorOn, PAID_VENDOR_OFF } from '../paid-vendors.ts'
import { SpendRefused } from '../llm/spend-guard.ts'
import { OWNER_POOL_LIMIT_REASON } from '../llm/spend-pool.ts'
import { apolloOrgEnrich, apolloPeopleSearch, EnrichError } from '../enrich/apollo.ts'
import { CreditRefused, refundCredits, refusalLookup, reserveCredits, settleCredits, type CreditHold } from '../enrich/credit-pool.ts'
import { pdlPeopleSearch } from '../enrich/pdl.ts'
import { providerContactLabel } from '../people/currency.ts'
import { contactAgreement, organizationContradicts, recordContactRejection, regradeFromKeptContacts } from './contact-agreement.ts'
import { getMasterKey } from '../secrets.ts'
import { runWithTenantSpend } from './spend-cap.ts'

export const MAX_PROFILES = 100
export const MAX_COMPANY_LOOKUPS = 50 // Apollo/PDL credit discipline: 1 org credit per distinct company, capped

export function migrateCommenterImport(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commenter_batches (
      id         TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      context    TEXT NOT NULL CHECK (length(context) BETWEEN 1 AND 500),
      total      INTEGER NOT NULL,
      job_id     TEXT REFERENCES scan_jobs(id) ON DELETE SET NULL,
      note       TEXT,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );
    CREATE INDEX IF NOT EXISTS commenter_batches_user ON commenter_batches (user_id, created_at);

    CREATE TABLE IF NOT EXISTS commenter_rows (
      id          TEXT PRIMARY KEY,
      batch_id    TEXT NOT NULL REFERENCES commenter_batches(id) ON DELETE CASCADE,
      profile_url TEXT NOT NULL CHECK (length(profile_url) BETWEEN 1 AND 500),
      slug        TEXT NOT NULL CHECK (length(slug) BETWEEN 1 AND 100),
      name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
      name_source TEXT NOT NULL CHECK (name_source IN ('csv','derived')),
      title       TEXT CHECK (title IS NULL OR length(title) <= 150),
      company     TEXT CHECK (company IS NULL OR length(company) <= 150),
      lead_id     TEXT REFERENCES leads(id) ON DELETE SET NULL,
      note        TEXT
    );
    CREATE INDEX IF NOT EXISTS commenter_rows_batch ON commenter_rows (batch_id);
  `)
  migrateInsertionOrder(db, ['commenter_rows'])
}

// Only personal profile URLs. Posts, articles, companies, schools, groups, feed items -
// anything else on linkedin.com - is rejected, because accepting it would invite a fetch.
const PROFILE_RE = /^(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/([a-z0-9][a-z0-9-]{0,98}[a-z0-9])\/?(?:[?#].*)?$/i

export function normalizeProfileUrl(raw: string): { url: string; slug: string } | { reason: string } {
  const s = raw.trim()
  if (!s) return { reason: 'blank' }
  if (/linkedin\.com\/(posts|feed|company|school|groups|jobs|pulse|article)/i.test(s)) {
    return { reason: 'only profile URLs (linkedin.com/in/...) are accepted - posts and pages are never fetched' }
  }
  const m = PROFILE_RE.exec(s)
  if (!m) {
    if (/linkedin\.com/i.test(s)) return { reason: 'not a profile URL - use linkedin.com/in/<name>' }
    return { reason: 'not a linkedin.com profile URL' }
  }
  const slug = m[1].toLowerCase()
  return { url: `https://www.linkedin.com/in/${slug}`, slug }
}

// Slug to display name: 'jane-doe-8a4b2112' -> 'Jane Doe'. Trailing tokens containing
// digits (LinkedIn's member-id suffix) are dropped. A guess from the URL text, always
// labeled 'derived' - never presented as profile data.
export function deriveName(slug: string): string {
  const parts = slug.split('-').filter(Boolean)
  const nameParts = parts.filter(p => !/\d/.test(p))
  const use = (nameParts.length > 0 ? nameParts : parts).slice(0, 4)
  return use.map(p => p[0].toUpperCase() + p.slice(1)).join(' ').slice(0, 150)
}

export interface ImportRow { profile_url: string; slug: string; name: string; name_source: 'csv' | 'derived'; title: string | null; company: string | null }
export interface ParsedImport { mode: 'csv' | 'urls'; valid: ImportRow[]; invalid: { line: string; reason: string }[]; overflow: number }

// Minimal CSV cell reader: quotes, escaped quotes, commas inside quotes.
function cells(line: string): string[] {
  const out: string[] = []
  let cur = '', q = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++ } else if (c === '"') q = false
      else cur += c
    } else if (c === '"' && cur === '') q = true
    else if (c === ',') { out.push(cur.trim()); cur = '' }
    else cur += c
  }
  out.push(cur.trim())
  return out
}

// Two input shapes. Column mode (primary): a CSV whose header names url/name/title/company
// columns - names come from the file and are labeled 'csv'. URL mode: one profile URL per
// line, name derived from the slug and labeled 'derived'. Both dedupe by profile URL and
// cap at MAX_PROFILES.
export function parseImport(text: string, max = MAX_PROFILES): ParsedImport {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const first = lines[0] ? cells(lines[0]).map(h => h.replace(/^"|"$/g, '')) : []
  // Prefer the contact columns over aliases regardless of order. A job_title or
  // generic URL can describe a vacancy, even when the person's own field is blank.
  const column = (...patterns: RegExp[]) => {
    for (const pattern of patterns) {
      const index = first.findLastIndex(h => pattern.test(h))
      if (index !== -1) return index
    }
  }
  const colIdx = {
    url: column(/^profile[ _]?url$/i, /^linkedin[ _]?url$/i, /^(linkedin|profile[ _]?link)$/i, /^(url|link)$/i),
    name: column(/^name$/i, /^(full[ _]?name|person)$/i),
    title: column(/^title$/i, /^(position|headline|role|job[ _]?title)$/i),
    company: column(/^company$/i, /^(organization|organisation|employer|org|company[ _]?name)$/i),
  }
  const columnMode = colIdx.url !== undefined
  const seen = new Set<string>()
  const valid: ImportRow[] = []
  const invalid: { line: string; reason: string }[] = []

  const pushUrlRow = (rawLine: string) => {
    const r = normalizeProfileUrl(rawLine.split(',')[0])
    if ('reason' in r) { if (r.reason !== 'blank') invalid.push({ line: rawLine.slice(0, 100), reason: r.reason }); return }
    if (seen.has(r.url)) return
    seen.add(r.url)
    valid.push({ profile_url: r.url, slug: r.slug, name: deriveName(r.slug), name_source: 'derived', title: null, company: null })
  }

  if (!columnMode) {
    for (const l of lines) pushUrlRow(l)
  } else {
    for (const l of lines.slice(1)) {
      const c = cells(l)
      const urlCell = c[colIdx.url!] ?? ''
      const r = normalizeProfileUrl(urlCell)
      if ('reason' in r) { invalid.push({ line: l.slice(0, 100), reason: r.reason === 'blank' ? 'missing profile URL' : r.reason }); continue }
      if (seen.has(r.url)) continue
      const csvName = (colIdx.name !== undefined ? c[colIdx.name] : '')?.trim() ?? ''
      const company = (colIdx.company !== undefined ? c[colIdx.company] : '')?.trim().slice(0, 150) || null
      const title = (colIdx.title !== undefined ? c[colIdx.title] : '')?.trim().slice(0, 150) || null
      // The slug always yields a derived fallback name, so a valid URL is enough on its own.
      seen.add(r.url)
      valid.push({
        profile_url: r.url, slug: r.slug,
        name: (csvName || deriveName(r.slug)).slice(0, 150),
        name_source: csvName ? 'csv' : 'derived',
        title, company,
      })
    }
  }
  const overflow = Math.max(0, valid.length - max)
  return { mode: columnMode ? 'csv' : 'urls', valid: valid.slice(0, max), invalid, overflow }
}

export interface ImportResult { batchId: string; jobId: string; imported: number }

// Writes the batch, ONE owning scan_job, and one lead per row - straight from the row,
// no LLM, no research, no verification. The job is born 'running' (the leads trigger
// requires it) and closed 'done' in the same transaction; the runner never sees it.
export function importCommenters(db: Database.Database, userId: string, rows: ImportRow[], context: string): ImportResult {
  const batchId = randomBytes(12).toString('hex')
  const jobId = randomBytes(12).toString('hex')
  const signal = context.trim().slice(0, 500)
  db.transaction(() => {
    db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, batch_id) VALUES (?, ?, 'Commenter import', '-', '-', 'running', ?)").run(jobId, userId, batchId)
    db.prepare('INSERT INTO commenter_batches (id, user_id, context, total, job_id) VALUES (?, ?, ?, ?, ?)').run(batchId, userId, signal, rows.length, jobId)
    const insRow = db.prepare('INSERT INTO commenter_rows (id, batch_id, profile_url, slug, name, name_source, title, company, lead_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const insLead = db.prepare("INSERT INTO leads (id, scan_job_id, name, company, contact, signal, source_url, score, signal_kind, source_kind) VALUES (?, ?, ?, ?, NULL, ?, ?, 50, 'competitor_complaint', 'commenter')")
    for (const r of rows) {
      const leadId = randomBytes(12).toString('hex')
      const display = (r.title ? `${r.name} - ${r.title}` : r.name).slice(0, 150)
      insLead.run(leadId, jobId, display, (r.company ?? '').slice(0, 150), signal, r.profile_url)
      insRow.run(randomBytes(12).toString('hex'), batchId, r.profile_url, r.slug, r.name, r.name_source, r.title, r.company, leadId)
    }
    db.prepare("UPDATE scan_jobs SET status = 'done', finished_at = CAST(strftime('%s','now') AS INTEGER), candidates = ? WHERE id = ?").run(rows.length, jobId)
  })()
  return { batchId, jobId, imported: rows.length }
}

// Company-level enrichment only: Apollo org (1 credit per distinct company, capped) plus
// people lookup on the tenant's own BYOK key, PDL people as the alternative. No emails are
// stored - people results are name/title strings, same as the scan waterfall. Silent on
// failure: a bonus, never the bar.
// #1167: its priced steps are counted on the tenant's account windows (lib/scan/spend-cap.ts runWithTenantSpend)
export async function enrichCommenters(db: Database.Database, tenantId: string, batchId: string, deps: { fetchImpl?: typeof fetch; master?: Buffer; env?: Record<string, string | undefined> } = {}): Promise<void> {
  return runWithTenantSpend(db, tenantId, () => enrichCommentersCounted(db, tenantId, batchId, deps))
}
async function enrichCommentersCounted(db: Database.Database, tenantId: string, batchId: string, deps: { fetchImpl?: typeof fetch; master?: Buffer; env?: Record<string, string | undefined> } = {}): Promise<void> {
  try { await enrichCommentersInner(db, tenantId, batchId, deps) } finally {
    // The score follows the evidence kept: a contact refused by the agreement checks must not keep contributing to the lead's reachability grade.
    try { const j = (db.prepare('SELECT job_id FROM commenter_batches WHERE id = ? AND user_id = ?').get(batchId, tenantId) as { job_id: string | null } | undefined)?.job_id; if (j) regradeFromKeptContacts(db, tenantId, j) } catch { /* the regrade never blocks the import */ }
  }
}
// The workspace credit pool (lib/enrich/credit-pool.ts, #363) is reserved before every credit-charging call here, as in
// the scan waterfall: a refusal (the tenant's day/month cap, or a reservation the store could not save) makes no call
// and is audited once; a refund or settle that cannot be saved keeps the full reservation (an over-count, never under).
async function holdCredits(db: Database.Database, tenantId: string, provider: 'apollo' | 'pdl', units: number, jobId: string, env?: Record<string, string | undefined>): Promise<CreditHold | null> {
  try { return await reserveCredits(db, tenantId, provider, units, { env }) } catch (e) {
    const why = e instanceof CreditRefused && e.reason === 'credit_cap' ? 'credit_cap' : 'credit_unsaved'
    audit(db, { tenantId, connector: `enrich:${provider}`, jobId, lookup: e instanceof CreditRefused && e.detail ? refusalLookup(e.detail) : 'workspace credits', status: why, results: 0 })
    return null
  }
}
// #1167: the account cap is 'spend_cap'; any other spend refusal (a price or store fault) is named as itself, never as the cap
const refusedAs = (e: SpendRefused) => (e.reason === OWNER_POOL_LIMIT_REASON ? 'spend_cap' : `spend_refused:${e.reason}`)
const quietly = async (f: () => Promise<void>) => { try { await f() } catch (e) { console.error('[commenters] credit accounting not saved (reservation kept):', e instanceof Error ? e.message.slice(0, 120) : 'error') } }

async function enrichCommentersInner(db: Database.Database, tenantId: string, batchId: string, deps: { fetchImpl?: typeof fetch; master?: Buffer; env?: Record<string, string | undefined> } = {}): Promise<void> {
  const batch = db.prepare('SELECT job_id FROM commenter_batches WHERE id = ? AND user_id = ?').get(batchId, tenantId) as { job_id: string | null } | undefined
  if (!batch?.job_id) return
  const leads = db.prepare("SELECT id, company, company_domain FROM leads WHERE scan_job_id = ? AND company <> ''").all(batch.job_id) as { id: string; company: string; company_domain: string | null }[]
  if (leads.length === 0) return
  const fetchImpl = deps.fetchImpl ?? fetch
  const master = deps.master ?? getMasterKey()
  // Refs #1099 (lib/paid-vendors.ts): Apollo and PDL are paid per call; neither key is read unless the operator named it in DAZL_PAID_VENDORS
  const env = deps.env ?? process.env
  const apolloKey = paidVendorOn('apollo', env) ? getEnabledCredential(db, tenantId, 'enrich:apollo', master) : null
  const pdlKey = apolloKey || !paidVendorOn('pdl', env) ? null : getEnabledCredential(db, tenantId, 'enrich:pdl', master)
  if (!apolloKey && !pdlKey) {
    if (!paidVendorOn('apollo', env) && !paidVendorOn('pdl', env)) { try { audit(db, { tenantId, connector: 'enrich', jobId: batch.job_id, lookup: 'Apollo and People Data Labs not called: dazl uses no paid third-party service by default (DAZL_PAID_VENDORS)', status: PAID_VENDOR_OFF, results: 0 }) } catch { /* a note only */ } }
    return
  }
  const now = Math.floor(Date.now() / 1000)
  const today = new Date().toISOString().slice(0, 10)

  const byCompany = new Map<string, { company: string; domain: string | null; leadIds: string[] }>()
  for (const l of leads) {
    const k = l.company.trim().toLowerCase()
    const g = byCompany.get(k) ?? { company: l.company.trim(), domain: l.company_domain, leadIds: [] }
    g.leadIds.push(l.id)
    byCompany.set(k, g)
  }
  let orgCreditsRefused = false
  for (const g of [...byCompany.values()].slice(0, MAX_COMPANY_LOOKUPS)) {
    if (apolloKey) {
      let org: Awaited<ReturnType<typeof apolloOrgEnrich>> = null
      // The org lookup's 1 credit, reserved before the claim; refused once = no more org lookups this batch (the
      // 0-credit people search below still runs on the lead's own domain).
      const hold = orgCreditsRefused ? null : await holdCredits(db, tenantId, 'apollo', 1, batch.job_id, deps.env)
      if (!hold) orgCreditsRefused = true
      // Same paid-replay class as the scan waterfall (#382): claim the org lookup ATOMICALLY before the call -
      // this route holds no job lease, so a double-run (or a crash between call and write) must never pay twice.
      // A lost race replays the winner's outcome: the org call is skipped and the people search below still runs
      // under its own gate (it is 0-credit and keyed on the lead's own domain, not the org record).
      const orgGate = hold ? auditTryReserve(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `org ${g.company}`.slice(0, 200), status: 'reserved', results: 0 }) : null
      if (hold && orgGate && 'prior' in orgGate) await quietly(() => refundCredits(db, hold)) // replayed: no call, the credit goes back
      if (hold && orgGate && !('prior' in orgGate)) try {
        org = await apolloOrgEnrich(apolloKey, { domain: g.domain, name: g.company }, fetchImpl)
        // A returned organization is the charged credit; no match or an error keeps the reservation (charge unknown).
        if (org) await quietly(() => settleCredits(db, hold, 1))
        // Company-level facts attach only when the organisation record is on the lead's own domain: a name-only match may be a same-name company elsewhere.
        const sameSite = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '').toLowerCase() === b.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/?#].*$/, '').toLowerCase()
        if (org && !sameSite(g.domain, org.website)) {
          const reason = g.domain ? `contact rejected: domain mismatch ${(org.website ?? 'unknown site').replace(/^https?:\/\/(?:www\.)?/, '').replace(/[/?#].*$/, '')} vs ${g.domain}` : 'contact rejected: no domain to confirm the company'
          auditSettleClaim(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `org ${g.company}`.slice(0, 200), status: reason, results: 0 }, orgGate.id, reason, 0)
          for (const leadId of g.leadIds) recordContactRejection(db, tenantId, leadId, { connector: 'enrich:apollo', reason, sourceUrl: org.website ?? `https://www.linkedin.com/company/${encodeURIComponent(g.company.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}` })
        } else if (org && (org.employees || org.industry)) {
          const bits = [org.employees ? `${org.employees} employees` : null, org.industry, org.founded ? `founded ${org.founded}` : null].filter(Boolean).join(' · ')
          for (const leadId of g.leadIds) addEnrichment(db, tenantId, leadId, { connector: 'enrich:apollo', kind: 'firmographic', value: bits.slice(0, 254), label: org.name, confidence: 75, source_url: org.linkedin ?? org.website ?? `https://${g.domain ?? ''}`, source_date: today, retrieved_at: now })
        }
        auditSettleClaim(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `org ${g.company}`.slice(0, 200), status: org ? 'ok' : 'empty', results: org ? 1 : 0 }, orgGate.id, org ? 'ok' : 'empty', org ? 1 : 0)
      } catch (e) {
        // #1167: the account's spend cap refused it before it was sent: credit back, claim released (a retry may run it), batch stops
        if (e instanceof SpendRefused) { await quietly(() => refundCredits(db, hold)); auditReleaseUnsent(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `org ${g.company}`.slice(0, 200), status: 'reserved', results: 0 }, orgGate.id, refusedAs(e)); return }
        auditSettleClaim(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `org ${g.company}`.slice(0, 200), status: e instanceof EnrichError ? e.code : 'error', results: 0 }, orgGate.id, e instanceof EnrichError ? e.code : 'error', 0)
        if (e instanceof EnrichError && e.code === 'auth') return
      }
      const peopleGate = auditTryReserve(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: 'reserved', results: 0 })
      if (!('prior' in peopleGate)) try {
        // A name-only organisation match NEVER supplies the lead's domain: its website is the other company's. Only the lead's own known domain keys the people search.
        const orgDomain = g.domain
        // A commenter's company is found by NAME, and a same-name company elsewhere shares it. Contacts attach only when the company's domain is known (the lead's own, or the one
        // Apollo's organisation record gives) and the person's own organisation agrees with it; otherwise nothing is attached and the refusal is recorded on the lead.
        if (!orgDomain) {
          auditSettleClaim(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: 'contact rejected: no domain to confirm the company', results: 0 }, peopleGate.id, 'contact rejected: no domain to confirm the company', 0)
          for (const leadId of g.leadIds) recordContactRejection(db, tenantId, leadId, { connector: 'enrich:apollo', reason: 'contact rejected: no domain to confirm the company', sourceUrl: `https://www.linkedin.com/company/${encodeURIComponent(g.company.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}` })
          continue
        }
        const found = await apolloPeopleSearch(apolloKey, { domain: orgDomain, name: g.company }, fetchImpl, 5)
        const people: typeof found = []
        for (const p of found) {
          const why = organizationContradicts(g.company, orgDomain, p.organization)
          if (!why) { people.push(p); continue }
          audit(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: why, results: 0 })
          for (const leadId of g.leadIds) recordContactRejection(db, tenantId, leadId, { connector: 'enrich:apollo', reason: why, sourceUrl: `https://${orgDomain}/` })
        }
        for (const leadId of g.leadIds) for (const p of people) addEnrichment(db, tenantId, leadId, { connector: 'enrich:apollo', kind: 'contact', value: `${p.name}${p.title ? ` - ${p.title}` : ''}`.slice(0, 254), label: providerContactLabel('enrich:apollo', p.recordDay ?? null), confidence: 70, source_url: p.linkedin ?? `https://${g.domain ?? ''}`, source_date: today, retrieved_at: now })
        auditSettleClaim(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: people.length ? 'ok' : 'empty', results: people.length }, peopleGate.id, people.length ? 'ok' : 'empty', people.length)
      } catch (e) {
        if (e instanceof SpendRefused) { auditReleaseUnsent(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: 'reserved', results: 0 }, peopleGate.id, refusedAs(e)); return } // #1167, as above
        auditSettleClaim(db, { tenantId, connector: 'enrich:apollo', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: e instanceof EnrichError ? e.code : 'error', results: 0 }, peopleGate.id, e instanceof EnrichError ? e.code : 'error', 0)
        if (e instanceof EnrichError && e.code === 'auth') return
      }
    } else if (pdlKey) {
      // PDL charges 1 credit per profile RETURNED: the same atomic gate makes a replay or double-run cost nothing.
      // Up to 5 profiles = up to 5 credits, reserved before the claim; refused = no more PDL searches this batch.
      const hold = await holdCredits(db, tenantId, 'pdl', 5, batch.job_id, deps.env)
      if (!hold) return
      const pdlGate = auditTryReserve(db, { tenantId, connector: 'enrich:pdl', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: 'reserved', results: 0 })
      if ('prior' in pdlGate) await quietly(() => refundCredits(db, hold)) // replayed: no call, the credits go back
      if (!('prior' in pdlGate)) try {
        const found = await pdlPeopleSearch(pdlKey, g.company, fetchImpl, 5, { env: deps.env, hints: { domain: g.domain } })
        await quietly(() => settleCredits(db, hold, found.length)) // charged per profile returned
        // PDL matches on the company NAME only. With no scan geography, only the company's DOMAIN can confirm it: the person's employer domain must equal the lead's.
        const people: typeof found = []
        for (const p of found) {
          const a = contactAgreement({ company_domain: g.domain, where: [] }, { domain: p.domain, place: p.place })
          const confirmed = a.ok && a.via === 'domain'
          if (confirmed) { people.push(p); continue }
          const reason = a.ok ? 'contact rejected: no domain or location to confirm the company' : a.reason
          audit(db, { tenantId, connector: 'enrich:pdl', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: reason, results: 0 })
          for (const leadId of g.leadIds) recordContactRejection(db, tenantId, leadId, { connector: 'enrich:pdl', reason, sourceUrl: `https://www.linkedin.com/company/${encodeURIComponent(g.company.toLowerCase().replace(/[^a-z0-9]+/g, '-'))}` })
        }
        for (const leadId of g.leadIds) for (const p of people) addEnrichment(db, tenantId, leadId, { connector: 'enrich:pdl', kind: 'contact', value: `${p.name}${p.title ? ` - ${p.title}` : ''}`.slice(0, 254), label: providerContactLabel('enrich:pdl', p.recordDay ?? null), confidence: 70, source_url: p.linkedin ?? `https://${g.domain ?? ''}`, source_date: today, retrieved_at: now })
        auditSettleClaim(db, { tenantId, connector: 'enrich:pdl', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: people.length ? 'ok' : (found.length ? 'contact rejected: no candidate confirmed the company domain' : 'empty'), results: people.length }, pdlGate.id, people.length ? 'ok' : (found.length ? 'contact rejected: no candidate confirmed the company domain' : 'empty'), people.length)
      } catch (e) {
        if (e instanceof SpendRefused) { await quietly(() => refundCredits(db, hold)); auditReleaseUnsent(db, { tenantId, connector: 'enrich:pdl', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: 'reserved', results: 0 }, pdlGate.id, refusedAs(e)); return } // #1167, as above
        auditSettleClaim(db, { tenantId, connector: 'enrich:pdl', jobId: batch.job_id, lookup: `people ${g.company}`.slice(0, 200), status: e instanceof EnrichError ? e.code : 'error', results: 0 }, pdlGate.id, e instanceof EnrichError ? e.code : 'error', 0)
        if (e instanceof EnrichError && e.code === 'auth') return
      }
    }
  }
}

export interface CommenterRowStatus { profile_url: string; name: string; name_source: 'csv' | 'derived'; title: string | null; company: string | null; lead_id: string | null; note: string | null }
export interface CommenterBatchStatus { batch_id: string; context: string; total: number; note: string | null; created_at: number; job_id: string | null; rows: CommenterRowStatus[] }

export function commenterBatchStatus(db: Database.Database, userId: string, batchId: string): CommenterBatchStatus | undefined {
  const batch = db.prepare('SELECT id, context, total, note, created_at, job_id FROM commenter_batches WHERE id = ? AND user_id = ?').get(batchId, userId) as { id: string; context: string; total: number; note: string | null; created_at: number; job_id: string | null } | undefined
  if (!batch) return undefined
  const rows = db.prepare('SELECT profile_url, name, name_source, title, company, lead_id, note FROM commenter_rows WHERE batch_id = ? ORDER BY rowid').all(batchId) as CommenterRowStatus[]
  return { batch_id: batch.id, context: batch.context, total: batch.total, note: batch.note, created_at: batch.created_at, job_id: batch.job_id, rows }
}

// Delete a batch and everything it made: enrichments and work-email lookups (#1036) on its
// leads first (explicit, per the approved design), then the leads, rows, owning job and batch. Tenant-scoped.
export function deleteCommenterBatch(db: Database.Database, userId: string, batchId: string): boolean {
  const batch = db.prepare('SELECT job_id FROM commenter_batches WHERE id = ? AND user_id = ?').get(batchId, userId) as { job_id: string | null } | undefined
  if (!batch) return false
  db.transaction(() => {
    if (batch.job_id) {
      db.prepare('DELETE FROM lead_enrichments WHERE lead_id IN (SELECT id FROM leads WHERE scan_job_id = ?)').run(batch.job_id)
      // work_email_lookups exists wherever migrateAllSqlite ran (every app DB); only a bare test DB without that table
      // (nothing to remove) is tolerated, any other failure still aborts the whole delete.
      let dropLookups: Database.Statement | null = null
      try { dropLookups = db.prepare('DELETE FROM work_email_lookups WHERE tenant_id = ? AND lead_id IN (SELECT id FROM leads WHERE scan_job_id = ?)') }
      catch (e) { if (!(e instanceof Error && /no such table: work_email_lookups/.test(e.message))) throw e }
      dropLookups?.run(userId, batch.job_id)
      // #1036: the addresses the crawl recorded for these leads' people (published, now recorded in prod too) go with the leads.
      for (const table of ['email_candidates', 'email_patterns']) {
        let st: Database.Statement | null = null
        try { st = db.prepare(`DELETE FROM ${table} WHERE tenant_id = ? AND lead_id IN (SELECT id FROM leads WHERE scan_job_id = ?)`) }
        catch (e) { if (!(e instanceof Error && new RegExp(`no such table: ${table}`).test(e.message))) throw e }
        st?.run(userId, batch.job_id)
      }
      db.prepare('DELETE FROM leads WHERE scan_job_id = ?').run(batch.job_id)
    }
    db.prepare('DELETE FROM commenter_rows WHERE batch_id = ?').run(batchId)
    db.prepare('DELETE FROM commenter_batches WHERE id = ?').run(batchId)
    if (batch.job_id) db.prepare('DELETE FROM scan_jobs WHERE id = ?').run(batch.job_id)
  })()
  return true
}

type StoredBatch = Omit<CommenterBatchStatus, 'rows' | 'total' | 'created_at'> & {
  total: number | string
  created_at: number | string
}

export function readCommenterBatch(db: Db, tenantId: string, batchId: string): Promise<CommenterBatchStatus | undefined> {
  return db.tx(function* (tx) {
    const lock = tx.kind === 'pg' ? ' FOR SHARE' : ''
    const batch = yield* tx.get<StoredBatch>(
      'SELECT id AS batch_id, context, total, note, created_at, job_id FROM commenter_batches WHERE id = ? AND user_id = ?' + lock,
      [batchId, tenantId],
    )
    if (!batch) return undefined
    const rows = yield* tx.all<CommenterRowStatus>(
      'SELECT profile_url, name, name_source, title, company, lead_id, note FROM commenter_rows WHERE batch_id = ? ORDER BY insert_seq',
      [batchId],
    )
    return { ...batch, total: Number(batch.total), created_at: Number(batch.created_at), rows }
  })
}

export function removeCommenterBatch(db: Db, tenantId: string, batchId: string): Promise<boolean> {
  return db.tx(function* (tx) {
    const lock = tx.kind === 'pg' ? ' FOR UPDATE' : ''
    const batch = yield* tx.get<{ job_id: string | null }>(
      'SELECT job_id FROM commenter_batches WHERE id = ? AND user_id = ?' + lock, [batchId, tenantId],
    )
    if (!batch) return false
    const job = batch.job_id && (yield* tx.get<{ id: string }>(
      'SELECT id FROM scan_jobs WHERE id = ? AND user_id = ?' + lock, [batch.job_id, tenantId],
    ))
    if (job) {
      const leadIds = 'SELECT id FROM leads WHERE scan_job_id = ?'
      for (const table of ['lead_enrichments', 'work_email_lookups', 'email_candidates', 'email_patterns']) {
        yield* tx.run(`DELETE FROM ${table} WHERE tenant_id = ? AND lead_id IN (${leadIds})`, [tenantId, job.id])
      }
      yield* tx.run('DELETE FROM leads WHERE scan_job_id = ?', [job.id])
    }
    yield* tx.run('DELETE FROM commenter_rows WHERE batch_id = ?', [batchId])
    yield* tx.run('DELETE FROM commenter_batches WHERE id = ? AND user_id = ?', [batchId, tenantId])
    if (job) yield* tx.run('DELETE FROM scan_jobs WHERE id = ? AND user_id = ?', [job.id, tenantId])
    return true
  })
}
