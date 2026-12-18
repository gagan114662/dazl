// Inbox and Outcomes conversations, paginated and filtered on the server (#369). One row per thread: the thread's
// deciding reply is chosen first, then filters apply, then the page is cut, so a busy play can never push an older
// conversation of another play off the page. Totals are counted over the same per-thread rows, independent of the page.
//
// The deciding reply of a thread is its newest message a person wrote; an auto-reply or a soft bounce decides only when
// the thread has nothing else (an out-of-office after "yes, tell me more" must not hide the yes). A later "no" or
// opt-out still closes an earlier "yes": both are written by a person.
//
// Read receipts live on the individual inbound_messages rows (#2329). Timestamps do not define import order.
// On the Db layer (both engines). Tenant scope: every row is the tenant's own inbound_messages; the lead and play come
// from leads joined through the tenant's own scan_jobs, so another tenant's lead id never labels or filters a row.
import { createHash } from 'node:crypto'
import { asDb, type Db, type DbLike, type Param } from '../db/client.ts'
import { NEEDS_OWNER_CLASSES, NOT_A_PERSON, PERSON_REPLY, SETTLED_STOPS, sqlList } from './needs-owner.ts'
import { displayStopReason } from './lifecycle.ts'

// Owner-facing states. needs_owner is the one rule in lib/outreach/needs-owner.ts, shared with lib/outcomes.ts.
const MACHINE = sqlList(NOT_A_PERSON)
export type InboxStatus = 'all' | 'needs_owner' | 'unread'
export const INBOX_STATUSES: InboxStatus[] = ['all', 'needs_owner', 'unread']
export const PAGE_MAX = 100

export interface InboxThread {
  thread_id: string; gmail_id: string; lead_id: string | null; job_id: string | null; from_email: string; excerpt: string
  classification: string; received_at: number; replies: number; company: string | null; lead_name: string | null
  followups_sent: number | null; stopped: string | null; unread: boolean; needs_owner: boolean
}
export interface InboxCounts { threads: number; needs_owner: number; unread: number; unread_needs_owner: number }
export interface InboxPage { threads: InboxThread[]; next_cursor: string | null; counts: InboxCounts }
// sentSince (#1040, Home's Replied / Interested tiles): only threads holding a person-written reply to a first email SENT at or
// after that time - never a test send or a send to a test-fixture lead - the same messages the tiles count.
export interface InboxQuery { jobId?: string | null; threadId?: string | null; status?: InboxStatus; classification?: string | null; cursor?: string | null; limit?: number; sentSince?: number | null }

// Cursor: the last row's (received_at, thread_id), opaque to the client. Anything malformed is refused, never guessed.
export function encodeCursor(at: number, threadId: string): string { return Buffer.from(JSON.stringify([at, threadId])).toString('base64url') }
export function decodeCursor(c: string): { at: number; threadId: string } | null {
  try {
    const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as unknown
    if (!Array.isArray(v) || v.length !== 2 || !Number.isSafeInteger(v[0]) || typeof v[1] !== 'string' || v[1].length > 200) return null
    return { at: v[0], threadId: v[1] }
  } catch { return null }
}

// The per-thread rows, before page filters. Window functions run on both engines (SQLite >= 3.25).
function threadsSql(jobFilter: boolean): string {
  return `WITH ranked AS (
      SELECT m.thread_id, m.gmail_id, m.lead_id, m.from_email, m.excerpt, m.classification, m.received_at,
             COUNT(*) OVER (PARTITION BY m.thread_id) AS replies,
             ROW_NUMBER() OVER (PARTITION BY m.thread_id ORDER BY CASE WHEN m.classification IN ${MACHINE} THEN 1 ELSE 0 END, m.received_at DESC, m.gmail_id DESC) AS rn,
             MAX(CASE WHEN m.inbox_read_at IS NULL THEN 1 ELSE 0 END) OVER (PARTITION BY m.thread_id) AS unread
      FROM inbound_messages m WHERE m.tenant_id = ?
    ), th AS (
      SELECT r.thread_id, r.gmail_id, r.lead_id, j.id AS job_id, r.from_email, r.excerpt, r.classification, r.received_at, r.replies,
             l.company, l.name AS lead_name, t.followups_sent, t.stopped,
             r.unread,
             CASE WHEN r.classification IN ${sqlList(NEEDS_OWNER_CLASSES)} AND (t.stopped IS NULL OR t.stopped = 'review'
               OR (r.classification = 'uncertain' AND t.stopped NOT IN ${sqlList(SETTLED_STOPS)})) THEN 1 ELSE 0 END AS needs_owner
      FROM ranked r
      LEFT JOIN leads l ON l.id = r.lead_id AND EXISTS (SELECT 1 FROM scan_jobs sj WHERE sj.id = l.scan_job_id AND sj.user_id = ?)
      LEFT JOIN scan_jobs j ON j.id = l.scan_job_id
      LEFT JOIN followup_threads t ON t.tenant_id = ? AND t.thread_id = r.thread_id
      WHERE r.rn = 1
    )
    SELECT * FROM th WHERE 1 = 1${jobFilter ? ' AND job_id = ?' : ''}`
}

export async function inboxPage(d: DbLike, tenantId: string, q: InboxQuery = {}): Promise<InboxPage> {
  const db = asDb(d)
  const limit = Math.max(1, Math.min(PAGE_MAX, Math.floor(q.limit ?? 50)))
  const base: Param[] = [tenantId, tenantId, tenantId]
  if (q.jobId) base.push(q.jobId)
  const sql = threadsSql(!!q.jobId)
  const where: string[] = [], params: Param[] = [...base]
  if (q.threadId) { where.push('thread_id = ?'); params.push(q.threadId) }
  if (q.status === 'needs_owner') where.push('needs_owner = 1')
  if (q.status === 'unread') where.push('unread = 1')
  // sentSince and class narrow the totals too (the tabs then count what the list shows: what Home's tile counted); the
  // selected status tab and the cursor never do, so the tabs stay navigable
  const scope: string[] = [], scopeParams: Param[] = []
  // the class filter (Home's Interested tile) is part of the scope too: the tabs count the interested threads the list shows
  if (q.classification) { scope.push('classification = ?'); scopeParams.push(q.classification) }
  if (q.sentSince !== null && q.sentSince !== undefined) {
    // the send's lead is read only when it is this tenant's own (as Home's tiles do): another tenant's lead never filters a row
    scope.push(`thread_id IN (SELECT r2.thread_id FROM inbound_messages r2
      JOIN outreach_messages om ON om.id = r2.outreach_message_id AND om.tenant_id = r2.tenant_id
      LEFT JOIN leads ol ON ol.id = om.lead_id AND EXISTS (SELECT 1 FROM scan_jobs lj WHERE lj.id = ol.scan_job_id AND lj.user_id = om.tenant_id)
      WHERE r2.tenant_id = ? AND r2.classification IN ${sqlList(PERSON_REPLY)} AND om.status = 'sent' AND om.sent_at >= ? AND COALESCE(om.test, 0) = 0
        AND (ol.source_kind IS NULL OR ol.source_kind <> 'test'))`)
    scopeParams.push(tenantId, q.sentSince)
  }
  where.push(...scope); params.push(...scopeParams)
  if (q.cursor) {
    const c = decodeCursor(q.cursor)
    if (!c) throw new InboxQueryError('bad_cursor')
    where.push('(received_at < ? OR (received_at = ? AND thread_id < ?))'); params.push(c.at, c.at, c.threadId)
  }
  params.push(limit + 1)
  const rows = await db.all<Omit<InboxThread, 'unread' | 'needs_owner'> & { unread: number; needs_owner: number }>(
    `SELECT * FROM (${sql}) x${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY received_at DESC, thread_id DESC LIMIT ?`, params)
  const page = rows.slice(0, limit).map(r => ({ ...r, stopped: displayStopReason(r.stopped), unread: r.unread === 1, needs_owner: r.needs_owner === 1 }))
  const last = page[page.length - 1]
  const c = await db.get<{ threads: number | null; needs_owner: number | null; unread: number | null; unread_needs_owner: number | null }>(
    `SELECT COUNT(*) AS threads, SUM(needs_owner) AS needs_owner, SUM(unread) AS unread, SUM(unread * needs_owner) AS unread_needs_owner FROM (${sql}) x${scope.length ? ' WHERE ' + scope.join(' AND ') : ''}`, [...base, ...scopeParams])
  return {
    threads: page,
    next_cursor: rows.length > limit && last ? encodeCursor(last.received_at, last.thread_id) : null,
    counts: { threads: Number(c?.threads ?? 0), needs_owner: Number(c?.needs_owner ?? 0), unread: Number(c?.unread ?? 0), unread_needs_owner: Number(c?.unread_needs_owner ?? 0) },
  }
}

type Reply = { gmail_id: string; excerpt: string; classification: string; received_at: number }
const replySql = 'SELECT gmail_id, excerpt, classification, received_at FROM inbound_messages WHERE tenant_id = ? AND thread_id = ?'

// A stable identifier for this exact displayed reply, not a credential. The route authorizes the operator and
// the write below resolves every identifier against the authenticated tenant's own thread before changing it.
function receipt(tenant: string, thread: string, row: Reply): string {
  return createHash('sha256').update(JSON.stringify([tenant, thread, row.gmail_id, Number(row.received_at), row.classification, row.excerpt])).digest('hex')
}

export async function markThreadRead(d: DbLike, tenantId: string, threadId: string, receipts: string[]): Promise<'read' | 'unread' | 'invalid' | 'not_found'> {
  const requested = new Set(receipts)
  const params = [tenantId, threadId]
  return asDb(d).tx(function* (t) {
    const rows = yield* t.all<Reply>(replySql, params)
    if (!rows.length) return 'not_found'
    const ids = rows.filter(row => requested.has(receipt(tenantId, threadId, row))).map(row => row.gmail_id)
    if (!ids.length || ids.length !== requested.size) return 'invalid'
    // Bound SQL parameters without truncating the displayed conversation. Never sweep up a concurrent insert.
    const now = Math.floor(Date.now() / 1000)
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500)
      yield* t.run(`UPDATE inbound_messages SET inbox_read_at = ?
        WHERE tenant_id = ? AND thread_id = ? AND inbox_read_at IS NULL AND gmail_id IN (${batch.map(() => '?').join(',')})`,
        [now, ...params, ...batch])
    }
    const pending = yield* t.get('SELECT 1 FROM inbound_messages WHERE tenant_id = ? AND thread_id = ? AND inbox_read_at IS NULL LIMIT 1', params)
    return pending ? 'unread' : 'read'
  })
}

export class InboxQueryError extends Error {
  code: 'bad_cursor' | 'bad_status' | 'bad_since'
  constructor(code: 'bad_cursor' | 'bad_status' | 'bad_since') { super(code); this.code = code }
}

// Query-string parsing for the route; refuses rather than guesses.
export function parseInboxQuery(sp: URLSearchParams): InboxQuery {
  const status = (sp.get('status') ?? 'all') as InboxStatus
  if (!INBOX_STATUSES.includes(status)) throw new InboxQueryError('bad_status')
  const limit = Number(sp.get('limit') ?? 50)
  const sinceRaw = sp.get('sent_since'), since = sinceRaw === null ? null : Number(sinceRaw)
  if (sinceRaw !== null && !(/^\d{1,12}$/.test(sinceRaw) && Number.isInteger(since))) throw new InboxQueryError('bad_since')
  return {
    sentSince: since,
    jobId: sp.get('job_id') || null, threadId: sp.get('thread') || null, status, classification: sp.get('class') || null, cursor: sp.get('cursor') || null,
    limit: Number.isFinite(limit) ? limit : 50,
  }
}

// Full original outreach and captured reply excerpts, oldest first.
export interface ThreadMsg { dir: 'out' | 'in'; kind: 'original' | 'followup' | 'reply'; subject: string | null; body: string; at: number; classification: string | null; receipt?: string }
export async function threadMessages(db: Db, tenantId: string, threadId: string): Promise<ThreadMsg[]> {
  const params = [tenantId, threadId]
  // Gmail can group two distinct sends together. Show the full chronology
  // instead of pairing every reply with whichever root synced first.
  const roots = await db.all<{ subject: string; body: string; at: number }>(
    `SELECT m.subject, m.body, COALESCE(m.sent_at, m.created_at) AS at FROM followup_threads t
     JOIN outreach_messages m ON m.tenant_id = t.tenant_id AND m.status = 'sent'
       AND (m.thread_id = t.thread_id OR (m.thread_id IS NULL AND m.lead_id = t.lead_id))
     WHERE t.tenant_id = ? AND t.thread_id = ?`, params)
  // A matched reply or review notice can exist without a stored outbound root. Display that excerpt on its own.
  const followups = !roots.length ? [] : await db.all<{ step: number; created_at: number }>(
    "SELECT step, created_at FROM followup_messages WHERE tenant_id = ? AND thread_id = ? AND status = 'sent'", params)
  const replies = await db.all<Reply>(replySql, params)
  const out: ThreadMsg[] = roots.map(root => ({ dir: 'out', kind: 'original', subject: root.subject, body: root.body, at: Number(root.at), classification: null }))
  for (const row of followups) out.push({ dir: 'out', kind: 'followup', subject: `Follow-up ${Number(row.step) + 1}`, body: '', at: Number(row.created_at), classification: null })
  for (const row of replies) out.push({ dir: 'in', kind: 'reply', subject: null, body: row.excerpt, at: Number(row.received_at), classification: row.classification, receipt: receipt(tenantId, threadId, row) })
  return out.sort((a, b) => a.at - b.at)
}
