// Fixed-window rate limiter shared by every app instance: the counter lives in the rate_limits table, and each check is
// one atomic upsert (works the same on SQLite and Postgres), so limits survive restarts and hold across instances.
// If the store cannot answer, what happens depends on the key's kind (DEGRADED below): auth, trial and anything that
// spends a shared cost FAILS CLOSED (refused until the store answers again), because a per-process allowance multiplies
// with every instance and every restart. Only the deliberately low-risk kinds listed as 'local' fall back to the
// per-process shadow. Protection is never removed or reset.
import { getDb } from './db/client.ts'
import type { Db } from './db/client.ts'
import { captureError } from './ops/errors.ts'

// unavailable: refused only because the shared store could not answer (the caller may say so instead of "too many")
// resetAt: the end of the window (ms) this call was counted in; a refund names it so it never lands in a later window.
export interface Limit { ok: boolean; retryAfterS: number; unavailable?: true; resetAt?: number }

// What a key's kind does while the shared store cannot answer. Every rateLimit call site's kind is listed here
// (test/rate-limit-degraded.test.ts checks); a kind that is not listed fails closed.
//   closed - refused: sign-in, sign-up and Google sign-in (brute force across instances), scans and trial admission,
//            and every action that calls a paid or shared provider (models, search, enrichment, CRM, billing, Gmail
//            reads, indexing) or schedules one.
//   local  - this process's own limit, as before limits were shared: actions that stay inside the app's own data and
//            cost nothing shared, and actions that must keep working for the recipient or the tenant's safety
//            (unsubscribe, quarantine). Transactional sends stay 'local': their budgets (daily cap, per-tenant send
//            count) are enforced in the send path itself, unchanged.
export type Degraded = 'closed' | 'local'
export const DEGRADED: Record<string, Degraded> = {
  // auth (reauth: password re-entry for a fresh session, the same brute-force surface as sign-in)
  reauth: 'closed', 'reauth-ip': 'closed',
  // email ownership and recovery (#357): link guessing, and mail dazl sends
  verify: 'closed', 'verify-send': 'closed', 'verify-send-ip': 'closed', 'verify-send-email': 'closed', 'verify-resend-ip': 'closed', 'verify-resend-min': 'closed', 'verify-resend-hour': 'closed', // the resend kinds (#1647)
  reset: 'closed', 'reset-ip': 'closed', 'reset-email': 'closed', 'email-change': 'closed',
  'signin-ip': 'closed', 'signin-acct': 'closed', signup: 'closed', 'signup-email': 'closed', google: 'closed', 'google-cb': 'closed',
  'preview-claim': 'closed', 'preview-claim-get': 'closed', 'preview-issue': 'closed', 'preview-google': 'closed', // public claim handoff surfaces (#416); the GET's own kind (#1673)
  'preview-report': 'closed', // the seller's proof report (#403): a session read of up to a few hundred queries
  // scans, trial admission and paid or shared providers
  scan: 'closed', icp: 'closed', icpurl: 'closed', qualify: 'closed', 'qualify-preview': 'closed', 'evidence-recheck': 'closed', 'hiring-feed': 'closed',
  'hiring-feed-retry': 'closed', 'page-signals': 'closed', 'source-review': 'closed', 'play-research': 'closed', 'find-contact': 'closed', 'work-email': 'closed', 'missing-field': 'closed',
  'settings:enrichment': 'closed', 'enrich-retry': 'closed', polish: 'closed', seo: 'closed', 'seo-brief': 'closed', newsjack: 'closed',
  'seo-idx': 'closed', 'commenter-import': 'closed', 'csv-import': 'closed', 'csv-resume': 'closed', crm: 'closed',
  workers: 'closed', // runtime worker runs (app/api/workers): shared host capacity, so no runs while limits cannot be counted
  // Connect LinkedIn (#1037): pairing codes, the extension's calls (per IP and per workspace) and the account check
  'adv-pair': 'closed', 'adv-me': 'closed', 'ext-li': 'closed', 'ext-li-ip': 'closed', 'ext-task-ip': 'closed',
  checkout: 'closed', llmkey: 'closed', 'trial-site': 'closed', 'trial-site-ip': 'closed', 'trial-site-day': 'closed', 'first-party': 'closed', sync: 'closed', 'replies-refresh': 'closed', adv: 'closed', watch: 'closed',
  'play-run-now': 'closed', // #1042 Find leads now: queues a real scan on the account's key and monthly scans
  // low risk: the app's own data, or must keep working
  track: 'local',            // #1616 funnel events from the browser: an allowlisted name and counts forwarded to PostHog, free, nothing stored
  'client-errors': 'local', 'csp-report': 'local', unsub: 'local', 'confirm-lead': 'local', 'quarantine-lead': 'local', 'lead-feedback': 'local', 'domain-review': 'local',
  'files-upload': 'local',   // #2591 row 7: the workspace's own files; its byte and file allowance is enforced in the same transaction as the upload
  'warm-report': 'local', 'warm-import': 'local', replies: 'local', profile: 'local', calcom: 'local', 'calcom-cfg': 'local', 'first-party-cfg': 'local',
  invite: 'local', 'invite-accept': 'local', sessions: 'local',
  'scan-estimate': 'local',   // read-only price estimate: no provider call, queues and counts nothing
  lookalike: 'local',         // #386 lookalike features from a supplied cohort: pure computation, no provider call, nothing stored
  'audit-denied': 'local',    // only spaces out the audit trail's own refusal events; the refusal itself never waits on it
  send: 'local', draft: 'local', reopen: 'local', sequences: 'local', 'ranking-fixture': 'local', 'verification-fixture': 'local',
  'plan-interest': 'local',   // GetFoolish/dazl-qa#2 "Tell me when plans open": one row of the caller's own, idempotent; no provider, no mail
  'inbox-fixture': 'local',   // test-only inbox fixture (#369): the designated test tenant's own rows; no provider or send
  'tech-fixture': 'local',    // test-only staging technology fixture (#769): a local page and the caller's own fixture rows; no provider
}
// The kind of a key is the longest listed prefix followed by ':' (keys may hold IPv6 addresses or emails after it).
export function degradedPolicy(key: string): Degraded {
  let best = ''
  for (const kind of Object.keys(DEGRADED)) if (key.startsWith(`${kind}:`) && kind.length > best.length) best = kind
  return best ? DEGRADED[best] : 'closed'
}
// How long a caller refused for an unavailable store is told to wait before trying again.
export const UNAVAILABLE_RETRY_S = 30

let calls = 0

// Per-process shadow of every key this process has counted, so a store outage never hands back an allowance:
//   seen    - the highest shared count this process has been told for the current window
//   offline - calls this process decided on its own while the store could not answer (they never reached the store)
// The decision is the shared count (or `seen` when the store is down) plus `offline`. When the store is healthy that is
// exactly the shared count; across an outage, a recovery, or the store flipping between the two, it still counts every
// call of the window. During an outage each instance enforces the limit on the traffic it sees, as before limits were
// shared.
const local = new Map<string, { seen: number; offline: number; resetAt: number }>()
function bucket(key: string, now: number) {
  if (local.size > 10_000) for (const [k, b] of local) if (b.resetAt <= now) local.delete(k)
  const b = local.get(key)
  return b && b.resetAt > now ? b : undefined
}
const decide = (count: number, resetAt: number, limit: number, now: number): Limit =>
  count <= limit ? { ok: true, retryAfterS: 0, resetAt } : { ok: false, retryAfterS: Math.ceil((resetAt - now) / 1000), resetAt }

export async function rateLimit(key: string, limit: number, windowMs: number, d?: Db, now = Date.now()): Promise<Limit> {
  const k = key.slice(0, 300)
  let r: { count: number; reset_at: number } | undefined
  let db: Db | undefined
  try {
    db = d ?? await getDb()
    r = await db.get<{ count: number; reset_at: number }>(
      `INSERT INTO rate_limits (key, count, reset_at) VALUES (?, 1, ?)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.reset_at <= ? THEN 1 ELSE rate_limits.count + 1 END,
         reset_at = CASE WHEN rate_limits.reset_at <= ? THEN ? ELSE rate_limits.reset_at END
       RETURNING count, reset_at`,
      [k, now + windowMs, now, now, now + windowMs])
    if (!r) throw new Error('rate limit upsert returned no row')
  } catch (e) {
    const kind = key.split(':')[0], why = e instanceof Error ? e.message : e
    if (degradedPolicy(k) === 'closed') {
      console.error('shared rate limit store unavailable; refusing (fails closed)', kind, why)
      return { ok: false, retryAfterS: UNAVAILABLE_RETRY_S, unavailable: true }
    }
    console.error('shared rate limit store unavailable; enforcing this process\'s own limit', kind, why)
    const b = bucket(k, now) ?? { seen: 0, offline: 0, resetAt: now + windowMs }
    b.offline++
    local.set(k, b)
    return decide(b.seen + b.offline, b.resetAt, limit, now)
  }
  // Expired windows are dead rows; sweep them now and then instead of on every call. A failed sweep changes nothing.
  if (++calls % 500 === 0) await db.run('DELETE FROM rate_limits WHERE reset_at <= ?', [now]).catch(() => {})
  const shared = Number(r.count), sharedReset = Number(r.reset_at)
  // While this process's window for the key is open, its offline calls keep counting, even if the shared row has
  // started a window of its own meanwhile (the outage began first); a fresh shadow starts only once that window is over.
  let b = bucket(k, now)
  if (!b) { b = { seen: 0, offline: 0, resetAt: sharedReset }; local.set(k, b) }
  b.resetAt = Math.max(b.resetAt, sharedReset)
  b.seen = Math.max(b.seen, shared)
  // resetAt names the STORE's window (the row a refund would move), not the shadow's, which may be older and longer.
  return { ...decide(shared + b.offline, b.resetAt, limit, now), resetAt: sharedReset }
}

// Gives one counted call of a key back: an admission that took its slot and then did nothing with it (lib/scan/
// trial-site-read.ts: a read refused by its own spend guard before any call). Best effort, and never below zero, into a
// closed window, or into a window other than the one the slot was counted in (resetAt, from the Limit the count
// returned: a window that rolled meanwhile keeps its fresh count). If the store cannot answer the slot stays spent (an
// allowance is never handed back on a guess) and the failure is recorded. The per-process shadow is left alone: it only
// ever over-counts.
export async function refundRateLimit(key: string, d?: Db, now = Date.now(), resetAt?: number): Promise<boolean> {
  try {
    const db = d ?? await getDb()
    const r = resetAt === undefined
      ? await db.run('UPDATE rate_limits SET count = count - 1 WHERE key = ? AND count > 0 AND reset_at > ?', [key.slice(0, 300), now])
      : await db.run('UPDATE rate_limits SET count = count - 1 WHERE key = ? AND count > 0 AND reset_at > ? AND reset_at = ?', [key.slice(0, 300), now, resetAt])
    return r.changes > 0
  } catch (e) { captureError(e, { source: 'process', where: `rate-limit:refund:${key.split(':')[0]}` }); return false } // the slot stays spent; recorded
}

export function clientIp(req: Request): string {
  const xff = req.headers.get('x-forwarded-for')
  return (xff ? xff.split(',')[0] : req.headers.get('x-real-ip') || 'unknown').trim()
}
