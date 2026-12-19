import type Database from 'better-sqlite3'
import type { Db, Tx, TxBody } from './db/client.ts'

// Plan limits count searches. Trial funding and eligible previously connected accounts are checked separately.
import { proAllowance } from './billing/pro-allowance.ts'
export type PlanId = 'free' | 'pro'
export const PLAN_LIMITS: Record<PlanId, { scansPerMonth: number | null }> = {
  free: { scansPerMonth: 50 },
  pro: { scansPerMonth: null }, // unlimited
}
// The published monthly price per plan (USD), and the cost disclosure that goes with any price (#402). The landing page
// and the product truth record (lib/product-truth.ts) both read these, so a price is stated in one place only. The
// charge itself is the Stripe price STRIPE_PRICE_PRO points at: change both together.
export const PLAN_PRICE_USD_MONTHLY: Record<PlanId, number> = { free: 0, pro: 49 }
// The disclosure for the deployment as it is configured: when Pro includes dazl-funded searches (lib/billing/pro-allowance.ts)
// it says how many; otherwise the long-standing text below. Server code reads this; a client component is handed the string.
export function priceDisclosure(env: Record<string, string | undefined> = process.env): string {
  const a = proAllowance(env)
  if (!a) return PRICE_DISCLOSURE
  return `Pro includes ${a.searchesPerMonth} searches a month, paid for by Dazl, and lets you import post commenters. The ${a.searchesPerMonth} are searches you start yourself in a workspace with no connected provider account; a search Dazl already paid for earlier in the same calendar month counts toward them, and a saved play's repeat runs do not use them. Dazl also covers free searches. Searches beyond the ${a.searchesPerMonth} included and bulk domain imports require an eligible provider account previously connected to this workspace. Your provider bills that usage separately, from the first search. You cannot add a new key.`
}
export const PRICE_DISCLOSURE = 'Pro lets you import post commenters and removes the monthly search count limit. Dazl covers free searches. Pro includes no extra searches. Bulk domain imports and searches beyond the free allowance require an eligible provider account previously connected to this workspace. Your provider bills that usage separately. You cannot add a new key.'

export function migratePlans(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenant_plans (
      tenant_id TEXT PRIMARY KEY,
      plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro')),
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT
    );
  `)
  // Stripe event ordering (lib/billing/stripe.ts): the created time of the last event that set this plan. PG:
  // 0007_stripe_event_order.sql.
  try { db.exec('ALTER TABLE tenant_plans ADD COLUMN stripe_event_at INTEGER') } catch { /* exists */ }
  // A same-second tie Stripe has not settled yet (lib/billing/stripe.ts): that second, until the read settles it.
  try { db.exec('ALTER TABLE tenant_plans ADD COLUMN stripe_reconcile_at INTEGER') } catch { /* exists */ }
  // The subscription's status as Stripe last reported it (lib/billing/stripe.ts): active, past_due after a failed
  // payment while Stripe retries, unpaid, canceled... The plan is what entitles; this says why. PG: 0009_subscription_status.sql.
  try { db.exec('ALTER TABLE tenant_plans ADD COLUMN subscription_status TEXT') } catch { /* exists */ }
}

// Every read and write here is on the Db layer (SQLite or Postgres). The sync quota for the scan code still on the raw
// handle is lib/billing/plans-sqlite.ts, re-exported below so its callers' imports are unchanged.
export const PLAN_SQL = 'SELECT plan FROM tenant_plans WHERE tenant_id = ?'
export async function readPlan(db: Db, tenantId: string): Promise<PlanId> {
  return (await db.get<{ plan: PlanId }>(PLAN_SQL, [tenantId]))?.plan ?? 'free'
}

// The subscription status Stripe last reported, null without one.
const BILLING_STATUS_SQL = 'SELECT subscription_status FROM tenant_plans WHERE tenant_id = ?'
export async function readBillingStatus(db: Db, tenantId: string): Promise<string | null> {
  return (await db.get<{ subscription_status: string | null }>(BILLING_STATUS_SQL, [tenantId]))?.subscription_status ?? null
}

// A transaction step: billing changes a plan only inside the transaction that records the Stripe event.
export function* writePlan(t: Tx, tenantId: string, plan: PlanId): TxBody<void> {
  yield* t.run('INSERT INTO tenant_plans (tenant_id, plan) VALUES (?, ?) ON CONFLICT (tenant_id) DO UPDATE SET plan = excluded.plan', [tenantId, plan])
}
// writePlan on its own, outside a Stripe event (operator and test fixtures).
export function savePlan(db: Db, tenantId: string, plan: PlanId): Promise<void> {
  return db.tx(t => writePlan(t, tenantId, plan))
}

export function monthStartS(now = new Date()): number {
  return Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) / 1000)
}

// Scans started this UTC month. Genuine failures do not count (the user gets the slot back); cancelled scans keep their charge because their provider work may already have run.
export const SCANS_THIS_MONTH_SQL = "SELECT count(*) AS n FROM scan_jobs WHERE user_id = ? AND created_at >= ? AND (status != 'failed' OR error = 'cancelled') AND funded_by != 'trial'"
// The quota for a plan and a count of scans. The scan route takes the plan from the shared store (getDb(), where the
// Stripe webhook writes it) and the count from the store its scans are written to, which is still the raw SQLite
// handle (lib/billing/plans-sqlite.ts); on SQLite both are the same connection.
export const planQuota = (plan: PlanId, used: number) => {
  const limit = PLAN_LIMITS[plan].scansPerMonth
  return { plan, used, limit, allowed: limit === null || used < limit }
}
// The plan, this month's scans and the limit, on the Db layer (SQLite or Postgres).
export async function readScanQuota(db: Db, tenantId: string, now = new Date()) {
  const used = Number((await db.get<{ n: number }>(SCANS_THIS_MONTH_SQL, [tenantId, monthStartS(now)]))!.n)
  return planQuota(await readPlan(db, tenantId), used)
}

export { scanQuota, scansThisMonth } from './billing/plans-sqlite.ts'
