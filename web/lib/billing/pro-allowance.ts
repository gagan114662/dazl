// Searches a paid Pro plan includes each month, funded by dazl on the same guarded path as a free search
// (lib/billing/trial-budget.ts: one reservation per search, settled against the ledger, the deployment's day ceiling).
//
// Before this, Pro removed the monthly count limit but funded nothing: a new account had its free searches and then
// no way to run another at any price (the pricing page said "Pro includes no extra searches").
//
// OFF unless BOTH numbers are set: DAZL_PRO_INCLUDED_SEARCHES (whole searches per UTC month) and
// DAZL_PRO_SCAN_RESERVE_USD (the most one included search may cost dazl). With either unset, a Pro account is
// admitted exactly as before. Nothing here changes a free account's limits.
import type Database from 'better-sqlite3'

export interface ProAllowance { searchesPerMonth: number; reserveUsd: number }
type Env = Record<string, string | undefined>

const positive = (v: string | undefined): number | null => {
  const n = Number(v)
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n > 0 ? n : null
}

export function proAllowance(env: Env = process.env): ProAllowance | null {
  const searches = positive(env.DAZL_PRO_INCLUDED_SEARCHES), reserveUsd = positive(env.DAZL_PRO_SCAN_RESERVE_USD)
  if (searches === null || reserveUsd === null || !Number.isInteger(searches)) return null
  return { searchesPerMonth: searches, reserveUsd }
}

// The most dazl can spend on one Pro account's included searches in a month.
export const proMonthMaxUsd = (a: ProAllowance): number => a.searchesPerMonth * a.reserveUsd

export const PRO_PLAN_SQL = "SELECT 1 AS x FROM tenant_plans WHERE tenant_id = ? AND plan = 'pro'"

export function monthStartSeconds(nowS: number): number {
  const d = new Date(nowS * 1000)
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000)
}

// For code still on the raw SQLite handle (the scan route and the runner). A store that cannot be read is not Pro.
export function proAllowanceForSync(db: Database.Database, tenantId: string, env: Env = process.env): ProAllowance | null {
  const a = proAllowance(env)
  if (!a) return null
  try { return db.prepare(PRO_PLAN_SQL).get(tenantId) ? a : null } catch { return null }
}
