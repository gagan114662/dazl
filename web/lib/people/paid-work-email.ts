// One paid lookup for the leads a finished search holds for their contact alone (owner decision 2026-12-25: one exception to "Claude
// is the only paid API"). It runs after the free website pass, so it only asks for people whose own address no page printed.
//
// Off unless the operator names 'prospeo' in DAZL_PAID_VENDORS and sets PROSPEO_API_KEY. Two caps bound the spend: lookups per search
// (DAZL_WORK_EMAIL_PER_SEARCH) and credits per rolling 30 days across every workspace (DAZL_WORK_EMAIL_MONTHLY).
//
// The search's own finish step calls it (lib/scan/runner.ts runDiscoverLane), which needs the free website pass switched on.
//
// It loosens no rule. A lead is asked about only when its proof, date, fit and buyer role already pass (state no_contact or
// ready_linkedin), and an answer is kept only when it is at the company's own domain and the card's own rule (discoverContact) reads it
// as this person's address. The row says the address came from Prospeo; it is never shown as published by the company, and
// Prospeo's word is not recorded as a mailbox check: dazl's own mail-server check (published-mail-routing.ts) runs next and decides Ready.
import { addEnrichmentTx, settleClaimTx, tryReserveTx, writeAudit, writeReleaseUnsent, writeSettleClaim, type AuditEntry } from '../connectors/store.ts'
import type { Db, TxBody } from '../db/client.ts'
import { discoverContact, discoverNotTheBuyer, discoverSite, discoverState, emailOnCompanySite, PROVIDER_EMAIL_LABEL, PROVIDER_EMAIL_SOURCE, type DiscoverStateLead } from '../discover/card.ts'
import { discoverStatesForDb } from '../discover/state-db.ts'
import { paidVendorOn } from '../paid-vendors.ts'
import { prospeoWorkEmail, type ProspeoStop } from './prospeo.ts'

export const PROSPEO = 'enrich:prospeo'
const PER_SEARCH = 40, MONTHLY = 75, WINDOW_S = 30 * 86_400, BUDGET_MS = 60_000, AT_ONCE = 2

type Env = Record<string, string | undefined>
// A missing setting is the default; anything that is not a whole number of 0 or more fails closed to 0.
const cap = (raw: string | undefined, fallback: number): number => raw === undefined || raw.trim() === '' ? fallback : /^\d{1,7}$/.test(raw.trim()) ? Number(raw.trim()) : 0

export interface PaidEmailSummary { asked: number; found: number; stopped: ProspeoStop | 'monthly_cap' | null }
export interface PaidEmailDeps {
  env?: Env
  fetchImpl?: typeof fetch
  now?: number
  alive?: () => boolean
  // the workspace's own rejections and exclusions (runner.ts discoveryRules): asked before the lookup and again with the address found
  allowed?: (leadId: string, name: string, email: string | null) => boolean
}

type Target = { id: string; name: string; site: string; lead: DiscoverStateLead }

// The leads one address away from Ready, best graded first so a small cap goes to the best fits.
async function targets(db: Db, tenantId: string, jobId: string, now: Date): Promise<Target[]> {
  const out: Target[] = []
  await discoverStatesForDb(db, tenantId, [jobId], now, lead => {
    const state = discoverState(lead)
    const contact = state === 'no_contact' || state === 'ready_linkedin' ? discoverContact(lead) : null
    const site = discoverSite((lead as { company_domain?: string | null }).company_domain)
    if (contact?.person && site && (!contact.email || contact.companyInbox) && !discoverNotTheBuyer(lead))
      out.push({ id: (lead as { id: string }).id, name: contact.person.name.replace(/^dr\.?\s+/i, ''), site, lead })
    return state
  })
  return out.sort((a, b) => (b.lead.fit ?? 0) - (a.lead.fit ?? 0))
}

export async function findPaidWorkEmails(db: Db, tenantId: string, jobId: string, deps: PaidEmailDeps = {}): Promise<PaidEmailSummary> {
  const env = deps.env ?? process.env
  const summary: PaidEmailSummary = { asked: 0, found: 0, stopped: null }
  const key = env.PROSPEO_API_KEY?.trim()
  if (!paidVendorOn('prospeo', env) || !key) return summary
  const now = deps.now ?? Math.floor(Date.now() / 1000)
  const monthly = cap(env.DAZL_WORK_EMAIL_MONTHLY, MONTHLY)
  const queue = (await targets(db, tenantId, jobId, new Date(now * 1000))).filter(t => deps.allowed?.(t.id, t.name, null) !== false)
  const perSearch = cap(env.DAZL_WORK_EMAIL_PER_SEARCH, PER_SEARCH)
  const deadline = AbortSignal.timeout(BUDGET_MS)

  // Count and claim in one write transaction, so two searches finishing together cannot both take the last credit. An unsettled claim
  // counts as spent: the call may have been charged.
  const claim = (entry: AuditEntry) => db.tx(function* (t): TxBody<{ id: string } | 'capped' | 'done' | 'enough'> {
    // a retried search keeps its claims, so the per-search cap holds across its attempts
    const asked = yield* t.get<{ n: number }>('SELECT COUNT(*) AS n FROM connector_claims WHERE tenant_id = ? AND connector = ? AND scan_job_id = ?', [tenantId, PROSPEO, jobId])
    if (Number(asked?.n ?? 0) >= perSearch) return 'enough'
    const used = yield* t.get<{ n: number }>("SELECT COUNT(*) AS n FROM connector_audit WHERE connector = ? AND created_at > ? AND (results > 0 OR status IN ('reserved', 'uncertain'))", [PROSPEO, now - WINDOW_S])
    if (Number(used?.n ?? 0) >= monthly) return 'capped'
    const got = yield* tryReserveTx(t, entry)
    return 'id' in got ? got : 'done'
  })

  async function worker(): Promise<void> {
    for (let t = queue.shift(); t; t = queue.shift()) {
      if (summary.stopped || deadline.aborted || deps.alive?.() === false) return
      const entry: AuditEntry = { tenantId, connector: PROSPEO, jobId, lookup: `work_email lead:${t.id}`, status: 'reserved', results: 0 }
      const got = await claim(entry)
      if (got === 'capped') { summary.stopped = 'monthly_cap'; await writeAudit(db, { ...entry, lookup: 'work_email', status: 'monthly_cap' }); return }
      if (got === 'enough') return
      if (got === 'done') continue // this search already asked about this lead
      summary.asked++
      const answer = await prospeoWorkEmail({ name: t.name, website: t.site }, key!, deps.fetchImpl, deadline)
      if (answer.status === 'stop') { summary.stopped = answer.why; await writeReleaseUnsent(db, entry, got.id, answer.why); return }
      if (answer.status === 'someone_else') { await writeSettleClaim(db, entry, got.id, 'contact rejected: another person', answer.charged ? 1 : 0); continue }
      if (answer.status !== 'found') { await writeSettleClaim(db, entry, got.id, answer.status === 'none' ? 'empty' : 'uncertain', 0); continue }
      const date = new Date(now * 1000).toISOString().slice(0, 10)
      const row = { connector: 'discover', kind: 'email', value: answer.email, label: PROVIDER_EMAIL_LABEL, confidence: null, source_url: PROVIDER_EMAIL_SOURCE, source_date: date, retrieved_at: now }
      const read = discoverContact({ ...t.lead, enrichments: [...(t.lead.enrichments ?? []), row] })
      const theirs = emailOnCompanySite(answer.email, null, t.site) && read?.email?.address === answer.email && !read.companyInbox
        && deps.allowed?.(t.id, t.name, answer.email) !== false && deps.alive?.() !== false
      const lead = t.id
      await db.tx(function* (t2): TxBody<void> {
        // results is the credits used: the monthly cap counts it, kept or not
        yield* settleClaimTx(t2, entry, got.id, theirs ? 'ok' : 'contact rejected: not this person at this company', answer.charged ? 1 : 0)
        if (theirs) yield* addEnrichmentTx(t2, tenantId, lead, row)
      })
      if (theirs) summary.found++
    }
  }
  await Promise.all(Array.from({ length: AT_ONCE }, worker))
  return summary
}
