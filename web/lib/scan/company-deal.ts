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

export type DealFields = { amount: string; currency: string; stage: string; expectedClose: string }
type DealInput = Partial<Record<keyof DealFields | 'create' | 'originalAmount' | 'originalCurrency', unknown>>
type StageEntry = { stage: string; at: string }
export type CompanyDeal = DealFields & { history: StageEntry[] }
type DealResult = { error: string; status: 400 | 403 | 404 | 409; current?: DealFields } | { saved: true; terms: DealFields }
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

export async function saveCompanyDeal(db: Db, user: Membership, domain: string, fields: DealInput, now = () => new Date()): Promise<DealResult> {
  const host = discoverSite(domain)
  if (!can(user.role, 'operate')) return { error: 'Your workspace role cannot edit deals.', status: 403 }
  if (!host || !(await readSavedCompany(db, user.tenantId, domain)).length) return { error: 'This company is no longer available in your workspace.', status: 404 }

  const text = (field: keyof DealFields) => {
    if (!Object.hasOwn(fields, field)) return undefined
    const value = fields[field]
    return typeof value === 'string' ? value.trim() : ''
  }
  const amount = text('amount')
  const currency = text('currency')?.toUpperCase()
  const stage = text('stage')
  const expectedClose = text('expectedClose')
  if (amount !== undefined && !/^\d{1,15}(?:\.\d{1,4})?$/.test(amount)) return { error: 'Enter an amount without commas, such as 12500.00.', status: 400 }
  if (currency !== undefined && !currencies.has(currency)) return { error: 'Enter a three-letter currency code, such as CAD.', status: 400 }
  if (stage !== undefined && (!stage || stage.length > 60)) return { error: 'Enter a stage of 1 to 60 characters.', status: 400 }
  if (expectedClose !== undefined) {
    const closeDate = new Date(expectedClose + 'T00:00:00Z')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expectedClose) || !Number.isFinite(closeDate.getTime()) || closeDate.toISOString().slice(0, 10) !== expectedClose) {
      return { error: 'Enter a valid expected close date.', status: 400 }
    }
  }

  const key = [user.tenantId, host]
  const entry = (value: string) => ({ stage: value, at: now().toISOString() })
  return db.tx<DealResult>(function* (t) {
    // Take the insertion guard's tenant lock before any deal-row lock, including on partial writes.
    if (t.kind === 'pg') yield* t.get('SELECT pg_advisory_xact_lock_shared(hashtext(?))', [user.tenantId])
    if (yield* t.get('SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = ?', [user.tenantId])) {
      return { error: 'This workspace is no longer available.', status: 404 }
    }
    if (fields.create === true) {
      if (amount === undefined || currency === undefined || stage === undefined || expectedClose === undefined) {
        return { error: 'Enter all four terms to record the first deal.', status: 400 }
      }
      const inserted = yield* t.run(`INSERT INTO company_deals (tenant_id, company_domain, amount, currency, stage, expected_close, stage_history)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, company_domain) DO NOTHING`, [...key, amount, currency, stage, expectedClose, JSON.stringify([entry(stage)])])
      if (inserted.changes) return { saved: true, terms: { amount, currency, stage, expectedClose } }
    }
    // Merge against the locked row so a stale form cannot replace a term it did not edit.
    const current = yield* t.get<DealRow>(`SELECT amount, currency, stage, expected_close, stage_history FROM company_deals
      WHERE tenant_id = ? AND company_domain = ?${t.kind === 'pg' ? ' FOR UPDATE' : ''}`, key)
    if (!current) return { error: 'This deal is no longer available. Reload the company page.', status: 404 }
    const savedTerms = { amount: current.amount, currency: current.currency, stage: current.stage, expectedClose: current.expected_close }
    if (fields.create === true) return { error: 'A deal was already saved for this company.', status: 409, current: savedTerms }
    if ((amount !== undefined || currency !== undefined) && (fields.originalAmount !== current.amount || fields.originalCurrency !== current.currency)) {
      return { error: 'The saved amount or currency changed.', status: 409, current: savedTerms }
    }
    const terms = {
      amount: amount ?? current.amount, currency: currency ?? current.currency,
      stage: stage ?? current.stage, expectedClose: expectedClose ?? current.expected_close,
    }
    const history: StageEntry[] = JSON.parse(current.stage_history)
    if (terms.stage !== current.stage) history.push(entry(terms.stage))
    yield* t.run(`UPDATE company_deals SET amount = ?, currency = ?, stage = ?, expected_close = ?, stage_history = ?
      WHERE tenant_id = ? AND company_domain = ?`, [terms.amount, terms.currency, terms.stage, terms.expectedClose, JSON.stringify(history), ...key])
    return { saved: true, terms }
  })
}
