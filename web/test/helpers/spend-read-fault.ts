import type { Db, Param } from '../../lib/db/client.ts'

// Status and history use different projections of the same job spend columns. Match the read, not the other columns it carries.
export const jobSpendRead = /\bspend_reserved_usd\b[\s\S]*\bspend_cap_reserved_usd\b[\s\S]*\bFROM scan_jobs\b/i

export function withUnreadSpend(db: Db, match = jobSpendRead): Db {
  const check = (sql: string) => { if (match.test(sql)) throw new Error('db down') }
  return {
    ...db,
    async get<T>(sql: string, params?: Param[]) { check(sql); return db.get<T>(sql, params) },
    async all<T>(sql: string, params?: Param[]) { check(sql); return db.all<T>(sql, params) },
  }
}
