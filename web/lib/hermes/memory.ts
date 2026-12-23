// #2591 row 2 (Hermes memory): what dazl remembers about one workspace for its next search - what it sells, who it rejected
// and which companies replied to its outreach - and the workspace's Forget for each item. Off unless DAZL_HERMES_MEMORY=1.
//
//  - Read only from the workspace's own stores: Memory and the profile (what it sells), lead_feedback (its explicit
//    rejections) and inbound_messages joined to its own leads (replies a person wrote). Every read takes the tenant, and a
//    lead counts only through a scan job of the same tenant.
//  - What the next search hears is advice to the discovery loop, so it spends no searches on these companies again. The
//    rejections stay enforced by the runner's own holds (lib/scan/runner.ts discoveryRules) whatever the loop returns.
//  - Forgetting a rejection is the existing reset (the row stays as history). Forgetting a reply never touches the inbox,
//    which also stops follow-ups: it is recorded in tenant_memory.forgotten_replies with the newest reply it covers, so a
//    later reply from the same company is remembered again.
import type { Db } from '../db/client.ts'
import { companyKey } from '../scan/evidence.ts'
import { accountSite } from '../scan/company-identity.ts'
import { normDomain, resetFeedback, type Level, type RejectReason } from '../scan/feedback.ts'
import { profileOffer } from '../scan/play-offer.ts'
import { isMissingSchema } from '../scan/play-offer-text.ts'
import { PERSON_REPLY, sqlList } from '../outreach/needs-owner.ts'

export const hermesMemoryEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.DAZL_HERMES_MEMORY === '1'

// Each remembered company costs the loop prompt tokens on every request of a run, so the next search hears only the newest.
export const MEMORY_SEARCH_ACCOUNTS = 40
export const MEMORY_SEARCH_EXAMPLES = 8
// What Settings lists. The search reads the newest of these.
const SHOWN = 200
const REPLIES_READ = 1000

export interface RememberedRejection { id: string; company: string; domain: string | null; level: Level; reason: RejectReason; person: string | null; event_date: string | null; at: number }
// interested: a positive reply; declined: a no; opted_out: asked not to be contacted; replied: any other answer a person wrote.
export type ReplyKind = 'interested' | 'declined' | 'opted_out' | 'replied'
export interface RememberedReply { key: string; company: string; domain: string | null; reply: ReplyKind; at: number; signal: string }
export interface SearchMemory { sells: string; rejected: RememberedRejection[]; replied: RememberedReply[] }
export interface MemorySearchInput { excludeAccounts: { company: string; company_domain: string | null }[]; exclude: string[]; examples: { company: string; site: string | null; signal: string }[] }

const REPLY_KIND: Record<string, ReplyKind> = { positive: 'interested', negative: 'declined', opt_out: 'opted_out', other: 'replied', uncertain: 'replied' }
// One company, whatever lead of it the reply came to: that lead's own website; else the one website its other replied leads
// under the same name carry; else its name without legal suffixes. One identity per company, so Forget removes it whole.
const accountKey = (company: string, domain: string | null): string => { const d = normDomain(domain); return d ? `site:${d}` : `name:${companyKey(company)}` }
function replyKeys(rows: ReplyRow[]): (r: ReplyRow) => string {
  const sites = new Map<string, Set<string>>()
  for (const r of rows) {
    const d = normDomain(r.company_domain), name = companyKey(r.company)
    if (d && name) sites.set(name, (sites.get(name) ?? new Set<string>()).add(d))
  }
  return r => {
    const known = normDomain(r.company_domain) ? null : sites.get(companyKey(r.company))
    return known?.size === 1 ? `site:${[...known][0]}` : accountKey(r.company, r.company_domain)
  }
}

type Forgotten = { key: string; upto: number }
const FORGOTTEN_SQL = 'SELECT forgotten_replies FROM tenant_memory WHERE tenant_id = ?'
function parseForgotten(raw: unknown): Forgotten[] {
  if (typeof raw !== 'string') return []
  const list: unknown = JSON.parse(raw)
  if (!Array.isArray(list)) throw new Error('forgotten_replies_unreadable')
  return list.filter((x): x is Forgotten => !!x && typeof (x as Forgotten).key === 'string' && Number.isFinite((x as Forgotten).upto))
}
// An older store has no lead_feedback, inbound_messages or forgotten_replies yet: nothing of that kind is remembered.
async function orNone<T>(read: Promise<T>, none: T): Promise<T> {
  try { return await read } catch (e) { if (isMissingSchema(e)) return none; throw e }
}

type RejectionRow = { id: string; level: Level; reason: RejectReason; company_key: string; domain: string | null; person_name: string | null; person_contact: string | null; event_date: string | null; created_at: number | string; company: string | null }
const REJECTIONS_SQL = `SELECT f.id, f.level, f.reason, f.company_key, f.domain, f.person_name, f.person_contact, f.event_date, f.created_at,
    (SELECT l.company FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = f.lead_id AND j.user_id = f.tenant_id) AS company
  FROM lead_feedback f WHERE f.tenant_id = ? AND f.verdict = 'reject' AND f.reset_at IS NULL ORDER BY f.version DESC LIMIT ${SHOWN}`
type ReplyRow = { classification: string; received_at: number | string; company: string; company_domain: string | null; signal: string }
const REPLIES_SQL = `SELECT m.classification, m.received_at, l.company, l.company_domain, l.signal
  FROM inbound_messages m JOIN leads l ON l.id = m.lead_id JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = m.tenant_id
  WHERE m.tenant_id = ? AND m.classification IN ${sqlList(PERSON_REPLY)} AND l.company <> ''
  ORDER BY m.received_at DESC LIMIT ${REPLIES_READ}`

async function readReplies(db: Pick<Db, 'all'>, tenantId: string, forgotten: Forgotten[]): Promise<RememberedReply[]> {
  const rows = await orNone(db.all<ReplyRow>(REPLIES_SQL, [tenantId]), [])
  const keyOf = replyKeys(rows)
  const out = new Map<string, RememberedReply>()
  for (const r of rows) {
    const key = keyOf(r), at = Number(r.received_at)
    // Rows are newest first, so a company's newest reply a person wrote decides how it replied.
    if (out.has(key) || forgotten.some(f => f.key === key && at <= f.upto)) continue
    out.set(key, { key, company: r.company, domain: key.startsWith('site:') ? key.slice(5) : null, reply: REPLY_KIND[r.classification] ?? 'replied', at, signal: r.signal })
  }
  return [...out.values()].slice(0, SHOWN)
}

export async function readSearchMemory(db: Db, tenantId: string): Promise<SearchMemory> {
  const rejected = (await orNone(db.all<RejectionRow>(REJECTIONS_SQL, [tenantId]), [])).map(r => ({
    id: r.id, company: r.company || r.company_key, domain: r.domain, level: r.level, reason: r.reason,
    person: r.person_name ?? r.person_contact, event_date: r.event_date, at: Number(r.created_at),
  }))
  const forgotten = parseForgotten((await orNone(db.get<{ forgotten_replies: string }>(FORGOTTEN_SQL, [tenantId]), undefined))?.forgotten_replies)
  return { sells: await profileOffer(db, tenantId), rejected, replied: await readReplies(db, tenantId, forgotten) }
}

// What the next search is told. Only a company-level rejection leaves the company out: a wrong person or a wrong timing
// still lets the company come back with someone else or a later event. Every company that replied is already talking to
// the seller; the interested ones are also examples of buyers to find more like.
export function memorySearchInput(m: SearchMemory): MemorySearchInput {
  const accounts = [
    ...m.rejected.filter(r => r.level === 'account').map(r => ({ company: r.company, domain: r.domain, at: r.at })),
    ...m.replied.map(r => ({ company: r.company, domain: r.domain, at: r.at })),
  ].sort((a, b) => b.at - a.at)
  const seen = new Set<string>(), excludeAccounts: MemorySearchInput['excludeAccounts'] = [], exclude: string[] = []
  for (const a of accounts) {
    const key = accountKey(a.company, a.domain)
    if (seen.has(key) || seen.size >= MEMORY_SEARCH_ACCOUNTS) continue
    seen.add(key)
    const site = accountSite(a.domain)
    if (site) excludeAccounts.push({ company: a.company, company_domain: site })
    else exclude.push(a.company)
  }
  const examples = m.replied.filter(r => r.reply === 'interested').slice(0, MEMORY_SEARCH_EXAMPLES)
    .map(r => ({ company: r.company, site: accountSite(r.domain), signal: r.signal }))
  return { excludeAccounts, exclude, examples }
}

export async function forgetRejection(db: Db, tenantId: string, id: string): Promise<boolean> {
  return resetFeedback(db, tenantId, id, 'forgotten in Memory')
}

// Forgets the company's replies up to its newest one now. False when this workspace remembers no reply under that key.
export async function forgetReply(db: Db, tenantId: string, key: string): Promise<boolean> {
  return db.tx(function* (t) {
    const window = yield* t.all<ReplyRow>(REPLIES_SQL, [tenantId])
    const keyOf = replyKeys(window)
    const rows = window.filter(r => keyOf(r) === key)
    if (!rows.length) return false
    // The list is read and written whole, so on Postgres the row is locked first: two forgets at once must not drop one of them.
    yield* t.run('INSERT INTO tenant_memory (tenant_id) VALUES (?) ON CONFLICT (tenant_id) DO NOTHING', [tenantId])
    const raw = yield* t.get<{ forgotten_replies: string }>(FORGOTTEN_SQL + (t.kind === 'pg' ? ' FOR UPDATE' : ''), [tenantId])
    const forgotten = parseForgotten(raw?.forgotten_replies)
    const newest = rows.find(r => !forgotten.some(f => f.key === key && Number(r.received_at) <= f.upto))
    if (!newest) return false
    // A company with no reply left among those read cannot come back without a newer reply, which is remembered again anyway,
    // so only its entry is dropped: the list stays as small as the replies read, and no Forget still in force is lost.
    const shown = new Set(window.map(keyOf))
    const next = [{ key, upto: Number(newest.received_at) }, ...forgotten.filter(f => f.key !== key && shown.has(f.key))]
    yield* t.run('UPDATE tenant_memory SET forgotten_replies = ? WHERE tenant_id = ?', [JSON.stringify(next), tenantId])
    return true
  })
}
