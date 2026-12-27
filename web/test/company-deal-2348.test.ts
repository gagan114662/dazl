import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { readCompanyDeal, saveCompanyDeal } from '../lib/scan/company-deal.ts'
import { deleteTenant } from '../lib/tenant/lifecycle.ts'
import { bothEngines } from './helpers/engines.ts'
import { domain, savedCompany, terms } from './helpers/company-deal-fixture.ts'

const workspace = { tenantId: 'seller', role: 'owner' } as const
const form = (edits: Partial<typeof terms> = {}) => ({ ...terms, ...edits, create: true })

bothEngines('#2348 saves one deal per company and dates the initial stage and each stage change', async ({ db }) => {
  await savedCompany(db, workspace.tenantId)
  const first = '2026-12-27T14:00:00.000Z'
  const changed = '2026-12-28T15:00:00.000Z'
  assert.deepEqual(await saveCompanyDeal(db, workspace, domain, form(), () => new Date(first)), { saved: true, terms })
  assert.deepEqual(await readCompanyDeal(db, workspace.tenantId, domain), { ...terms, history: [{ stage: 'Discovery', at: first }] })
  await saveCompanyDeal(db, workspace, 'www.' + domain, { stage: 'Proposal' }, () => new Date(changed))
  await saveCompanyDeal(db, workspace, domain, { amount: '13000', originalAmount: terms.amount, originalCurrency: terms.currency }, () => new Date('2026-12-29T15:00:00Z'))
  assert.deepEqual(await readCompanyDeal(db, workspace.tenantId, domain), {
    amount: '13000', currency: 'CAD', stage: 'Proposal', expectedClose: '2027-01-29',
    history: [{ stage: 'Discovery', at: first }, { stage: 'Proposal', at: changed }],
  })
})

bothEngines('#2348 preserves a newer stage when a stale editor changes only the close date', async ({ db }) => {
  await savedCompany(db, workspace.tenantId)
  // Production company-page hold reason at 214cb7b8; only the reason code is reused, not a customer's lead.
  await db.run("UPDATE leads SET review_reason = 'location_mismatch' WHERE scan_job_id = ?", [workspace.tenantId])
  const first = '2026-12-27T14:00:00.000Z'
  const changed = '2026-12-28T15:00:00.000Z'
  await saveCompanyDeal(db, workspace, domain, form(), () => new Date(first))
  await saveCompanyDeal(db, workspace, domain, { stage: 'Proposal' }, () => new Date(changed))
  const expectedClose = '2027-02-05'
  const saved = await saveCompanyDeal(db, workspace, domain, { expectedClose })
  const expected = { ...terms, stage: 'Proposal', expectedClose }
  assert.deepEqual(saved, { saved: true, terms: expected })
  assert.deepEqual(await readCompanyDeal(db, workspace.tenantId, domain), {
    ...expected, history: [{ stage: 'Discovery', at: first }, { stage: 'Proposal', at: changed }],
  })
})

bothEngines('#2348 refuses a stale money edit without blocking an independent close-date edit', async ({ db }) => {
  await savedCompany(db, workspace.tenantId)
  await saveCompanyDeal(db, workspace, domain, form())
  const original = { originalAmount: terms.amount, originalCurrency: terms.currency }
  await saveCompanyDeal(db, workspace, domain, { ...original, currency: 'USD' })
  const conflict = await saveCompanyDeal(db, workspace, domain, { ...original, amount: '13000' })
  assert.ok('error' in conflict && conflict.status === 409)
  assert.deepEqual(conflict.current, { ...terms, currency: 'USD' })
  const independent = await saveCompanyDeal(db, workspace, domain, { expectedClose: '2027-02-05' })
  assert.deepEqual(independent, { saved: true, terms: { ...terms, currency: 'USD', expectedClose: '2027-02-05' } })
  const retry = await saveCompanyDeal(db, workspace, domain, { ...original, originalCurrency: 'USD', amount: '13000', currency: 'CAD' })
  assert.deepEqual(retry, { saved: true, terms: { ...terms, amount: '13000', expectedClose: '2027-02-05' } })
})

bothEngines('#2348 refuses a competing first save without replacing the existing deal or history', async ({ db }) => {
  await savedCompany(db, workspace.tenantId)
  const first = '2026-12-27T14:00:00.000Z'
  await saveCompanyDeal(db, workspace, domain, form(), () => new Date(first))
  const competing = await saveCompanyDeal(db, workspace, domain, form({ amount: '14000', currency: 'USD', stage: 'Proposal' }))
  assert.ok('error' in competing && competing.status === 409)
  assert.deepEqual(competing.current, terms)
  assert.deepEqual(await readCompanyDeal(db, workspace.tenantId, domain), { ...terms, history: [{ stage: 'Discovery', at: first }] })
})

bothEngines('#2348 refuses deal changes after workspace deletion is requested but before erasure', async ({ db }) => {
  await savedCompany(db, workspace.tenantId)
  const first = '2026-12-27T14:00:00.000Z'
  await saveCompanyDeal(db, workspace, domain, form(), () => new Date(first))
  await deleteTenant(db, workspace.tenantId, { policy: { suppressions: 'erase' }, requestedBy: workspace.tenantId, until: 'requested' })
  const partial = await saveCompanyDeal(db, workspace, domain, { stage: 'Proposal' })
  assert.ok('error' in partial && partial.status === 404)
  const full = await saveCompanyDeal(db, workspace, domain, form({ stage: 'Won' }))
  assert.ok('error' in full && full.status === 404)
  assert.deepEqual(await readCompanyDeal(db, workspace.tenantId, domain), { ...terms, history: [{ stage: 'Discovery', at: first }] })
})

bothEngines('#2348 keeps deals scoped to saved companies in the current workspace and refuses viewer writes', async ({ db }) => {
  await savedCompany(db, workspace.tenantId)
  await savedCompany(db, 'second')
  const other = { tenantId: 'second', role: 'operator' } as const
  await saveCompanyDeal(db, workspace, domain, form())
  assert.equal(await readCompanyDeal(db, other.tenantId, domain), null)
  await saveCompanyDeal(db, other, domain, form({ amount: '3500', stage: 'Negotiation' }))
  assert.ok('error' in await saveCompanyDeal(db, { ...workspace, role: 'viewer' }, domain, form({ stage: 'Won' })))
  assert.ok('error' in await saveCompanyDeal(db, workspace, 'not-saved.example', form()))
  assert.equal((await readCompanyDeal(db, workspace.tenantId, domain))?.stage, 'Discovery')
  assert.equal((await readCompanyDeal(db, other.tenantId, domain))?.stage, 'Negotiation')
})

test('#2348 rejects invalid currency and impossible close dates without creating a deal', async () => {
  const raw = new Database(':memory:')
  const db = sqliteDb(raw)
  try {
    migrateAllSqlite(raw)
    await savedCompany(db, workspace.tenantId)
    assert.ok('error' in await saveCompanyDeal(db, workspace, domain, form({ currency: 'ZZZ' })))
    assert.ok('error' in await saveCompanyDeal(db, workspace, domain, form({ expectedClose: '2027-02-29' })))
    assert.equal(await readCompanyDeal(db, workspace.tenantId, domain), null)
  } finally { await db.close() }
})

test('POST /api/companies/deal #2348 returns conflicting terms only within the active workspace', () => {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', './test/helpers/company-deal-route-2348-runtime.mts'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr || child.stdout || child.error?.message)
})
