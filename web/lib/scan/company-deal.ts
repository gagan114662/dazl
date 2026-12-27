import type Database from 'better-sqlite3'
import type { Db } from '../db/client.ts'
import { discoverSite } from '../discover/card.ts'
import { can, type Membership } from '../workspaces.ts'
import { readSavedCompany } from './saved-company.ts'

export function migrateCompanyDeals(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS company_deals (
    tenant_id TEXT NOT NULL,
    company_domain TEXT NOT NULL,
    amount TEXT NOT NULL,
    currency TEXT NOT NULL,
    stage TEXT NOT NULL,
    expected_close TEXT NOT NULL,
    stage_history TEXT NOT NULL,
    PRIMARY KEY (tenant_id, company_domain)
  )`)
}

type DealFields = { amount: string; currency: string; stage: string; expectedClose: string }
type StageEntry = { stage: string; at: string }
export type CompanyDeal = DealFields & { history: StageEntry[] }
type DealResult = { error: string; status: 400 | 403 | 404 } | { saved: true }
type DealRow = Omit<DealFields, 'expectedClose'> & { expected_close: string; stage_history: string }
const currencies = new Set(Intl.supportedValuesOf('currency'))

export async function readCompanyDeal(db: Db, tenantId: string, domain: string): Promise<CompanyDeal | null> {
  const host = discoverSite(domain)
  if (!host) return null
  const row = await db.get<DealRow>(`SELECT amount, currency, stage, expected_close, stage_history
    FROM company_deals WHERE tenant_id = ? AND company_domain = ?`, [tenantId, host])
  if (!row) return null
  return { amount: row.amount, currency: row.currency, stage: row.stage, expectedClose: row.expected_close, history: JSON.parse(row.stage_history) }
}

export async function saveCompanyDeal(db: Db, user: Membership, domain: string, fields: Partial<Record<keyof DealFields, unknown>>, now = () => new Date()): Promise<DealResult> {
  const host = discoverSite(domain)
  if (!can(user.role, 'operate')) return { error: 'Your workspace role cannot edit deals.', status: 403 }
  if (!host || !(await readSavedCompany(db, user.tenantId, domain)).length) return { error: 'This company is no longer available in your workspace.', status: 404 }

  const text = (field: keyof DealFields) => {
    const value = fields[field]
    return typeof value === 'string' ? value.trim() : ''
  }
  const amount = text('amount')
  const currency = text('currency').toUpperCase()
  const stage = text('stage')
  const expectedClose = text('expectedClose')
  if (!/^\d{1,15}(?:\.\d{1,4})?$/.test(amount)) return { error: 'Enter an amount without commas, such as 12500.00.', status: 400 }
  if (!currencies.has(currency)) return { error: 'Enter a three-letter currency code, such as CAD.', status: 400 }
  if (!stage || stage.length > 60) return { error: 'Enter a stage of 1 to 60 characters.', status: 400 }
  const closeDate = new Date(expectedClose + 'T00:00:00Z')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expectedClose) || !Number.isFinite(closeDate.getTime()) || closeDate.toISOString().slice(0, 10) !== expectedClose) {
    return { error: 'Enter a valid expected close date.', status: 400 }
  }

  const key = [user.tenantId, host]
  const entry = () => ({ stage, at: now().toISOString() })
  await db.tx(function* (t) {
    const inserted = yield* t.run(`INSERT INTO company_deals (tenant_id, company_domain, amount, currency, stage, expected_close, stage_history)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, company_domain) DO NOTHING`, [...key, amount, currency, stage, expectedClose, JSON.stringify([entry()])])
    if (inserted.changes) return
    // Serialize the history read and write; SQLite takes its write lock at transaction start.
    const current = yield* t.get<{ stage: string; stage_history: string }>(`SELECT stage, stage_history FROM company_deals
      WHERE tenant_id = ? AND company_domain = ?${t.kind === 'pg' ? ' FOR UPDATE' : ''}`, key)
    if (!current) throw new Error('Company deal disappeared during save')
    const history: StageEntry[] = JSON.parse(current.stage_history)
    if (current.stage !== stage) history.push(entry())
    yield* t.run(`UPDATE company_deals SET amount = ?, currency = ?, stage = ?, expected_close = ?, stage_history = ?
      WHERE tenant_id = ? AND company_domain = ?`, [amount, currency, stage, expectedClose, JSON.stringify(history), ...key])
  })
  return { saved: true }
}
