import type Database from 'better-sqlite3'
import { dateInZone, readAccountZone, zoneOrFallback } from '../account-zone.ts'
import type { Db } from '../db/client.ts'
import { discoverSite } from '../discover/card.ts'
import { can, type Membership } from '../workspaces.ts'
import { readSavedCompany } from './saved-company.ts'

export function migrateCompanyRenewals(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS company_renewals (
    tenant_id TEXT NOT NULL,
    company_domain TEXT NOT NULL,
    renewal_date TEXT NOT NULL,
    PRIMARY KEY (tenant_id, company_domain)
  );
  CREATE INDEX IF NOT EXISTS company_renewals_due ON company_renewals (tenant_id, renewal_date, company_domain)`)
}

export async function readCompanyRenewal(db: Db, tenantId: string, domain: string): Promise<string | null> {
  const host = discoverSite(domain)
  if (!host) return null
  const row = await db.get<{ renewal_date: string }>(`SELECT renewal_date FROM company_renewals
    WHERE tenant_id = ? AND company_domain = ?`, [tenantId, host])
  return row?.renewal_date ?? null
}

export async function listUpcomingRenewals(db: Db, tenantId: string, now = new Date()) {
  const today = dateInZone(now.getTime() / 1000, zoneOrFallback(await readAccountZone(db, tenantId)))
  const end = new Date(`${today}T00:00:00Z`)
  end.setUTCDate(end.getUTCDate() + 90)
  // ISO calendar dates sort chronologically without depending on the database session's time zone.
  return db.all<{ company_domain: string; renewal_date: string }>(`SELECT company_domain, renewal_date FROM company_renewals
    WHERE tenant_id = ? AND renewal_date BETWEEN ? AND ? ORDER BY renewal_date, company_domain`,
  [tenantId, today, end.toISOString().slice(0, 10)])
}

type RenewalResult = { saved: true } | { error: string; status: 400 | 403 | 404 }

export async function saveCompanyRenewal(db: Db, user: Membership, domain: string, date: unknown, scanDb = () => db): Promise<RenewalResult> {
  if (!can(user.role, 'operate')) return { error: 'Your workspace role cannot edit renewals.', status: 403 }
  if (typeof date !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { error: 'Enter a valid renewal date.', status: 400 }
  }
  const parsed = new Date(`${date}T00:00:00Z`)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    return { error: 'Enter a valid renewal date.', status: 400 }
  }
  const host = discoverSite(domain)
  // Lead visibility gates the first save, not edits to an existing customer record.
  if (!host || (!(await readCompanyRenewal(db, user.tenantId, domain)) && !(await readSavedCompany(scanDb(), user.tenantId, domain)).length)) {
    return { error: 'This company is no longer available in your workspace.', status: 404 }
  }
  return db.tx<RenewalResult>(function* (t) {
    // Serialize the tombstone check with the deletion request before writing the renewal row.
    if (t.kind === 'pg') yield* t.get('SELECT pg_advisory_xact_lock_shared(hashtext(?))', [user.tenantId])
    if (yield* t.get('SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = ?', [user.tenantId])) {
      return { error: 'This workspace is no longer available.', status: 404 }
    }
    yield* t.run(`INSERT INTO company_renewals (tenant_id, company_domain, renewal_date) VALUES (?, ?, ?)
      ON CONFLICT (tenant_id, company_domain) DO UPDATE SET renewal_date = excluded.renewal_date`, [user.tenantId, host, date])
    return { saved: true }
  })
}
