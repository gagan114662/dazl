import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { readCompanyDeal, saveCompanyDeal } from '../lib/scan/company-deal.ts'
import { bothEngines } from './helpers/engines.ts'
import { domain, savedCompany, terms } from './helpers/company-deal-fixture.ts'

const workspace = { tenantId: 'seller', role: 'owner' } as const
const form = (edits: Partial<typeof terms> = {}) => ({ ...terms, ...edits })

bothEngines('#2348 saves one deal per company and dates the initial stage and each stage change', async ({ db }) => {
  await savedCompany(db, workspace.tenantId)
  const first = '2026-12-27T14:00:00.000Z'
  const changed = '2026-12-28T15:00:00.000Z'
  assert.deepEqual(await saveCompanyDeal(db, workspace, domain, form(), () => new Date(first)), { saved: true, terms })
  assert.deepEqual(await readCompanyDeal(db, workspace.tenantId, domain), { ...terms, history: [{ stage: 'Discovery', at: first }] })
  await saveCompanyDeal(db, workspace, 'www.' + domain, form({ stage: 'Proposal' }), () => new Date(changed))
  await saveCompanyDeal(db, workspace, domain, form({ amount: '13000', stage: 'Proposal' }), () => new Date('2026-12-29T15:00:00Z'))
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

test('POST /api/companies/deal #2348 refuses a write after the active workspace changes', () => {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', './test/helpers/company-deal-route-2348-runtime.mts'], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr || child.stdout || child.error?.message)
})
