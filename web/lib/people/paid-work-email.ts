// One paid lookup for the leads a finished search holds for their contact alone: Clay, the owner's one extra paid source (owner's yes,
// 2026-12-25; AGENTS.md). It runs after the free website pass, so it only asks about people whose own address no page printed.
//
// Off unless CLAY_API_KEY and DAZL_CLAY_LOOKUP=1 are both set, and then only for an account on the subscription allow-list (the
// accounts whose searches run on the operator's own plans, lib/llm/chatgpt-test.ts). Two caps bound the spend: PER_SEARCH lookups a
// search and PER_DAY across every workspace in any 24 hours. Each lookup is claimed in connector_claims and reserved on the search's
// spend cap before the run is sent. A claim is given back only when nothing was sent for it, so no lead is looked up twice.
//
// The search's own finish step calls it (lib/scan/runner.ts runDiscoverLane), which needs the free website pass switched on.
//
// It loosens no rule. A lead is asked about only when its proof, date, fit and buyer role already pass (state no_contact or
// ready_linkedin), and an answer is kept only when it carries the person's name at the company's own domain: the card's own rule
// (discoverContact) must read it as this person's address. The row says the lookup found it, never that the company printed it; it
// is never sent automatically (lib/outreach/service.ts likelyRecipientState), and dazl's own mail-server check
// (published-mail-routing.ts) runs next and decides Ready.
//
// Its trace step holds counts only. Clay is asked through its own fetch (deps.fetchImpl, never the run's recorded fetch), because the
// request carries the person's name and the reply their address.
import { addEnrichmentTx, settleClaimTx, tryReserveTx, writeReleaseUnsent, writeSettleClaim, type AuditEntry } from '../connectors/store.ts'
import type { Db, TxBody } from '../db/client.ts'
import { discoverContact, discoverNotTheBuyer, discoverSite, discoverState, emailOnCompanySite, PROVIDER_EMAIL_LABEL, PROVIDER_EMAIL_SOURCE, type DiscoverStateLead } from '../discover/card.ts'
import { discoverStatesForDb } from '../discover/state-db.ts'
import { traceStep } from '../evals/steps.ts'
import { chatgptTestUser, soleMember } from '../llm/chatgpt-test.ts'
import { clayWorkEmails, type ClayOptions, type ClayStop } from './clay.ts'

export const CLAY = 'enrich:clay'
export const PER_SEARCH = 40, PER_DAY = 200
const DAY_S = 86_400

type Env = Record<string, string | undefined>
export const clayLookupKey = (env: Env = process.env): string | null => {
  const key = env.CLAY_API_KEY?.trim()
  return key && env.DAZL_CLAY_LOOKUP === '1' ? key : null
}

export interface PaidEmailSummary {
  held: number        // named leads one address away from Ready
  barred: number      // of those, left out by the workspace's own rules
  already: number     // asked about by an earlier attempt of this search
  over_cap: number    // left out by the search or day cap
  asked: number       // sent to Clay
  found: number       // kept: the person's own address at the company's domain
  not_theirs: number  // an address that is not this person's at this company
  none: number        // no address
  uncertain: number   // no readable answer: possibly charged, never asked again
  stopped: ClayStop | null
  skipped?: 'account_not_allowed'
}
export interface PaidEmailDeps extends Pick<ClayOptions, 'fetchImpl' | 'sleep' | 'clock' | 'waitMs'> {
  env?: Env
  now?: number
  alive?: () => boolean
  // the workspace's own rejections and exclusions (runner.ts discoveryRules): asked before the lookup and again with the address found
  allowed?: (leadId: string, name: string, email: string | null) => boolean
}

type Target = { id: string; name: string; site: string; company: string; lead: DiscoverStateLead }

// The leads one address away from Ready, best graded first so a small cap goes to the best fits.
async function targets(db: Db, tenantId: string, jobId: string, now: Date): Promise<Target[]> {
  const out: Target[] = []
  await discoverStatesForDb(db, tenantId, [jobId], now, lead => {
    const state = discoverState(lead)
    const contact = state === 'no_contact' || state === 'ready_linkedin' ? discoverContact(lead) : null
    const row = lead as { id: string; company?: string | null; company_domain?: string | null }
    const site = discoverSite(row.company_domain)
    if (contact?.person && site && (!contact.email || contact.companyInbox) && !discoverNotTheBuyer(lead))
      out.push({ id: row.id, name: contact.person.name.replace(/^dr\.?\s+/i, ''), site, company: row.company ?? '', lead })
    return state
  })
  return out.sort((a, b) => (b.lead.fit ?? 0) - (a.lead.fit ?? 0))
}

const zero = (): PaidEmailSummary => ({ held: 0, barred: 0, already: 0, over_cap: 0, asked: 0, found: 0, not_theirs: 0, none: 0, uncertain: 0, stopped: null })

/** null when the lookup is switched off: then nothing is read, claimed, sent or traced. */
export async function findPaidWorkEmails(db: Db, tenantId: string, jobId: string, deps: PaidEmailDeps = {}): Promise<PaidEmailSummary | null> {
  const env = deps.env ?? process.env
  const key = clayLookupKey(env)
  if (!key) return null
  return traceStep('lookup', 'clay.work_email', () => ({}), note => lookup(db, tenantId, jobId, key, env, deps, note.fail), summary => ({ ...summary }))
}

async function lookup(db: Db, tenantId: string, jobId: string, key: string, env: Env, deps: PaidEmailDeps, fail: (code: string) => void): Promise<PaidEmailSummary> {
  const summary = zero()
  if (!chatgptTestUser(tenantId, env) || !await soleMember(db, tenantId)) return { ...summary, skipped: 'account_not_allowed' }
  const now = deps.now ?? Math.floor(Date.now() / 1000)
  const all = await targets(db, tenantId, jobId, new Date(now * 1000))
  const queue = all.filter(t => deps.allowed?.(t.id, t.name, null) !== false)
  summary.held = all.length
  summary.barred = all.length - queue.length
  if (!queue.length || deps.alive?.() === false) return summary

  // Both caps are read and the leads claimed in one write transaction, so two searches finishing together cannot both take the last
  // of the day. A claim counts as spent whatever came of it; only a claim given back below (nothing sent) frees its place.
  const entry = (t: Target): AuditEntry => ({ tenantId, connector: CLAY, jobId, lookup: `work_email lead:${t.id}`, status: 'reserved', results: 0 })
  const claimed = await db.tx(function* (tx): TxBody<{ t: Target; entry: AuditEntry; id: string }[]> {
    const prior = new Set((yield* tx.all<{ lookup: string }>('SELECT lookup FROM connector_claims WHERE tenant_id = ? AND connector = ? AND scan_job_id = ?', [tenantId, CLAY, jobId])).map(r => r.lookup))
    const day = Number((yield* tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM connector_claims WHERE connector = ? AND claimed_at > ?', [CLAY, now - DAY_S]))?.n ?? 0)
    let room = Math.max(0, Math.min(PER_SEARCH - prior.size, PER_DAY - day))
    const won: { t: Target; entry: AuditEntry; id: string }[] = []
    for (const t of queue) {
      const e = entry(t)
      if (prior.has(e.lookup)) { summary.already++; continue }
      if (room === 0) { summary.over_cap++; continue }
      const got = yield* tryReserveTx(tx, e)
      if (!('id' in got)) { summary.already++; continue }
      won.push({ t, entry: e, id: got.id }); room--
    }
    return won
  })
  if (!claimed.length) return summary

  let answer: Awaited<ReturnType<typeof clayWorkEmails>>
  try {
    answer = await clayWorkEmails(claimed.map(c => ({ name: c.t.name, domain: c.t.site, company: c.t.company })), key, deps)
  } catch (error) {
    for (const c of claimed) await writeReleaseUnsent(db, c.entry, c.id, 'not sent: error before the run')
    throw error
  }
  summary.stopped = answer.stopped
  if (answer.stopped && answer.stopped !== 'spend_refused') fail(`clay_${answer.stopped}`)
  for (const c of claimed.slice(answer.sent)) await writeReleaseUnsent(db, c.entry, c.id, `not sent: ${answer.stopped ?? 'stopped'}`)
  summary.asked = answer.sent
  const date = new Date(now * 1000).toISOString().slice(0, 10)
  for (const [i, a] of answer.answers.entries()) {
    const { t, entry: e, id } = claimed[i]
    // a non-terminal status keeps the claim reserved: possibly charged, never asked again (lib/connectors/store.ts settleClaimTx)
    if (a.status === 'uncertain') { summary.uncertain++; await writeSettleClaim(db, e, id, 'uncertain', 0); continue }
    if (a.status === 'none') { summary.none++; await writeSettleClaim(db, e, id, 'empty', 0); continue }
    const row = { connector: 'discover', kind: 'email', value: a.email, label: PROVIDER_EMAIL_LABEL, confidence: null, source_url: PROVIDER_EMAIL_SOURCE, source_date: date, retrieved_at: now }
    const read = discoverContact({ ...t.lead, enrichments: [...(t.lead.enrichments ?? []), row] })
    const theirs = emailOnCompanySite(a.email, null, t.site) && read?.email?.address === a.email && !read.companyInbox
      && deps.allowed?.(t.id, t.name, a.email) !== false && deps.alive?.() !== false
    await db.tx(function* (tx): TxBody<void> {
      yield* settleClaimTx(tx, e, id, theirs ? 'ok' : 'contact rejected: not this person at this company', 1)
      if (theirs) yield* addEnrichmentTx(tx, tenantId, t.id, row)
    })
    if (theirs) summary.found++
    else summary.not_theirs++
  }
  if (summary.uncertain) fail('clay_no_answer')
  return summary
}
