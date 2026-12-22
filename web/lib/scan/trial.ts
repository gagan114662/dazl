import { createHash } from 'node:crypto'
import type { Db, Tx, TxBody } from '../db/client.ts'
import type Database from 'better-sqlite3'
import { migrateTrialBudget, proAllowanceFor, trialQaExempt, trialQaExemptAccount, trialScanAllowance } from '../billing/trial-budget.ts'
import { monthStartSeconds, PRO_PLAN_SQL, proAllowance, type ProAllowance } from '../billing/pro-allowance.ts'

// Free trial: a few scans per new account run on the server's shared operator key, so a new
// user can see real results before adding their own AI key. Abuse limits sit on top:
// a hard per-account cap and a per-IP daily throttle. The operator key lives only in the
// server environment - it is never returned to clients, committed, or logged.
export const TRIAL_SCANS_PER_ACCOUNT = 3
export const TRIAL_SCANS_PER_IP_PER_DAY = 9

export function migrateTrial(db: Database.Database): void {
  // the free-scans count reads the budget ledger too (TRIAL_USED_SQL joins trial_reservations), so a store set up with the trial tables has it
  migrateTrialBudget(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS trial_scans (
      tenant_id TEXT NOT NULL,
      job_id TEXT NOT NULL,
      ip_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );
    CREATE INDEX IF NOT EXISTS trial_scans_tenant ON trial_scans (tenant_id, created_at);
    CREATE INDEX IF NOT EXISTS trial_scans_ip ON trial_scans (ip_hash, created_at);
  `)
}

export interface OperatorKey { vendor: 'anthropic'; key: string }

// The shared key that funds trial scans. Absent means the trial is off and keyless
// accounts behave exactly as before (asked for their own key up front).
export function operatorKey(env: NodeJS.ProcessEnv = process.env): OperatorKey | null {
  const key = env.DAZL_TRIAL_ANTHROPIC_KEY?.trim()
  return key ? { vendor: 'anthropic', key } : null
}

// Raw IPs are never stored: the throttle works on a fixed-salt hash, which is enough to
// count "scans from the same network today" without keeping anyone's address around.
export const ipHash = (ip: string): string =>
  createHash('sha256').update(`dazl-trial-v1:${ip}`).digest('hex')

export type TrialDeny = 'not_configured' | 'account_cap' | 'ip_throttle'
// For code still on the raw SQLite handle (the scan route and the runner). A store that cannot be read is not Pro.
export function proAllowanceForSync(db: Database.Database, tenantId: string, env: Record<string, string | undefined> = process.env): ProAllowance | null {
  const a = proAllowance(env)
  if (!a) return null
  try { return db.prepare(PRO_PLAN_SQL).get(tenantId) ? a : null } catch { return null }
}

// plan 'pro': the count is this month's included Pro searches (lib/billing/pro-allowance.ts), not the free ones.
export interface TrialState { funded: boolean; reason?: TrialDeny; used: number; remaining: number; plan?: 'pro'; allowance?: number }

// Which trial searches count as used. Owner rule (2026-12-12): a search that FAILED is never charged, so it is not a used one
// once its run has settled, whatever it had spent or saved; one that failed before any cost is given back at once. A search the
// person stopped ('cancelled') keeps its slot, and so does every finished one, except a free search that stopped at its spending
// limit before finding any company (done trial_budget_reached, 0 candidates). Admission enforces the same count under its lock
// #1910: a free search that ran to its end and saved no lead is given back once per account, ever: the reservation that carries the
// give-back (given_back_at, written when it settled) is not a used one.
// (lib/billing/trial-budget.ts releasedBeforeCost, pinned equal by test/failed-search-not-charged.test.ts and
// test/trial-interrupted-attempt.test.ts); this one drives the free-scans counter and the first check.
const TRIAL_USED_SQL = `SELECT count(*) AS n FROM trial_scans t JOIN scan_jobs j ON j.id = t.job_id
     LEFT JOIN trial_reservations r ON r.job_id = j.id AND r.tenant_id = t.tenant_id AND r.kind = 'scan'
     WHERE t.tenant_id = ?
       AND (j.status != 'failed' OR COALESCE(j.error, '') = 'cancelled'
         OR (COALESCE(j.error, '') = 'accounting_uncertain' OR COALESCE(j.spend_reserved_usd, 0) > 0)
           AND NOT (r.settled_at IS NOT NULL AND COALESCE(r.settled_attempt = j.attempts, FALSE)))
       AND NOT (j.status = 'done' AND COALESCE(j.error, '') = 'trial_budget_reached' AND COALESCE(j.candidates, -1) = 0 AND r.settled_at IS NOT NULL AND r.settled_attempt = j.attempts)
       AND NOT (j.status = 'done' AND r.given_back_at IS NOT NULL AND r.settled_at IS NOT NULL AND r.settled_attempt = j.attempts)`
// The same count over the searches started since the month began: what a Pro account has used of its month.
const PRO_MONTH_USED_SQL = `${TRIAL_USED_SQL} AND t.created_at >= ?`
const proDecision = (pro: ProAllowance, used: number): TrialState => used >= pro.searchesPerMonth
  ? { funded: false, reason: 'account_cap', used, remaining: 0, plan: 'pro', allowance: pro.searchesPerMonth }
  : { funded: true, used, remaining: pro.searchesPerMonth - used, plan: 'pro', allowance: pro.searchesPerMonth }
const TRIAL_IP_SQL = 'SELECT count(*) AS n FROM trial_scans WHERE ip_hash = ? AND created_at >= ?'
const dayStartS = (now: Date) => Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000)

// The decision, given the two counts; ipUsed is only read when the account is under its cap.
// exempt (#1579, DAZL_TRIAL_QA_EXEMPT in lib/billing/trial-budget.ts): the operator's acceptance account has no per-account count to
// run out of and is not held to its network's scans per day, so it is never refused account_cap or ip_throttle and its counter always
// shows the full allowance. Admission (the day's spending ceiling) still decides whether its scan runs.
function trialDecision(used: number, ipUsed: () => number, exempt = false): TrialState {
  if (exempt) return { funded: true, used, remaining: TRIAL_SCANS_PER_ACCOUNT }
  if (used >= TRIAL_SCANS_PER_ACCOUNT) return { funded: false, reason: 'account_cap', used, remaining: 0 }
  if (ipUsed() >= TRIAL_SCANS_PER_IP_PER_DAY) return { funded: false, reason: 'ip_throttle', used, remaining: TRIAL_SCANS_PER_ACCOUNT - used }
  return { funded: true, used, remaining: TRIAL_SCANS_PER_ACCOUNT - used }
}

// The exempt check for the synchronous store handle: the account's address is read from the same store. No query while the switch is
// unset; an account that cannot be read is not exempt.
function qaExemptSync(db: Database.Database, tenantId: string, env: NodeJS.ProcessEnv): boolean {
  if (!(env.DAZL_TRIAL_QA_EXEMPT ?? '').trim()) return false
  try {
    const email = (db.prepare('SELECT email FROM users WHERE id = ?').get(tenantId) as { email?: unknown } | undefined)?.email
    return typeof email === 'string' && trialQaExempt(email, env)
  } catch { return false }
}

export function trialStatus(db: Database.Database, tenantId: string, ip: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): TrialState {
  if (!operatorKey(env)) return { funded: false, reason: 'not_configured', used: 0, remaining: 0 }
  const pro = proAllowanceForSync(db, tenantId, env)
  if (pro) return proDecision(pro, (db.prepare(PRO_MONTH_USED_SQL).get(tenantId, monthStartSeconds(Math.floor(now.getTime() / 1000))) as { n: number }).n)
  const used = (db.prepare(TRIAL_USED_SQL).get(tenantId) as { n: number }).n
  return trialDecision(used, () => (db.prepare(TRIAL_IP_SQL).get(ipHash(ip || 'unknown'), dayStartS(now)) as { n: number }).n, qaExemptSync(db, tenantId, env))
}

async function readTrialDecision(db: Db, tenantId: string, ip: string, now: Date, env: NodeJS.ProcessEnv): Promise<{ state: TrialState; checkGoogleAllowance: boolean }> {
  if (!operatorKey(env)) return { state: { funded: false, reason: 'not_configured', used: 0, remaining: 0 }, checkGoogleAllowance: false }
  const pro = await proAllowanceFor(db, tenantId, env)
  if (pro) return { state: proDecision(pro, Number((await db.get<{ n: number }>(PRO_MONTH_USED_SQL, [tenantId, monthStartSeconds(Math.floor(now.getTime() / 1000))]))!.n)), checkGoogleAllowance: false }
  const used = Number((await db.get<{ n: number }>(TRIAL_USED_SQL, [tenantId]))!.n)
  const exempt = await trialQaExemptAccount(db, tenantId, env)
  const ipUsed = used >= TRIAL_SCANS_PER_ACCOUNT || exempt ? 0 : Number((await db.get<{ n: number }>(TRIAL_IP_SQL, [ipHash(ip || 'unknown'), dayStartS(now)]))!.n)
  return { state: trialDecision(used, () => ipUsed, exempt), checkGoogleAllowance: !exempt }
}

// The admission preflight keeps the original refusal codes. Google or password eligibility is decided by admitTrialScan.
export async function readTrialAdmissionStatus(db: Db, tenantId: string, ip: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): Promise<TrialState> {
  return (await readTrialDecision(db, tenantId, ip, now, env)).state
}

export async function readTrialStatus(db: Db, tenantId: string, ip: string, now = new Date(), env: NodeJS.ProcessEnv = process.env): Promise<TrialState> {
  const { state, checkGoogleAllowance } = await readTrialDecision(db, tenantId, ip, now, env)
  if (!checkGoogleAllowance) return state
  const { used } = state
  // #1095: an account without Google has one free scan, not three; the counter says so (admission enforces it, lib/billing/trial-budget.ts)
  // Past that one, nothing changes here: the refusal (google_required) and its Link Google step speak, as they did before.
  const allowance = state.remaining > 0 ? await trialScanAllowance(db, tenantId, env) : TRIAL_SCANS_PER_ACCOUNT
  return used < allowance ? { ...state, remaining: Math.min(state.remaining, allowance - used) } : state
}

const RECORD_TRIAL_SCAN = 'INSERT INTO trial_scans (tenant_id, job_id, ip_hash, created_at) VALUES (?, ?, ?, ?)'
// The acceptance account keeps its attempt and spend records without consuming the network allowance.
const trialNetwork = (ip: string, exempt: boolean) => exempt ? '' : ipHash(ip || 'unknown')

export function recordTrialScan(db: Database.Database, tenantId: string, jobId: string, ip: string, env: NodeJS.ProcessEnv = process.env): void {
  db.prepare(RECORD_TRIAL_SCAN).run(tenantId, jobId, trialNetwork(ip, qaExemptSync(db, tenantId, env)), Math.floor(Date.now() / 1000))
}

export function* recordTrialScanStep(t: Tx, tenantId: string, jobId: string, ip: string, now: number, env: NodeJS.ProcessEnv = process.env): TxBody<void> {
  const account = (env.DAZL_TRIAL_QA_EXEMPT ?? '').trim() ? yield* t.get<{ email: string }>('SELECT email FROM users WHERE id = ?', [tenantId]) : undefined
  yield* t.run(RECORD_TRIAL_SCAN, [tenantId, jobId, trialNetwork(ip, typeof account?.email === 'string' && trialQaExempt(account.email, env)), now])
}
