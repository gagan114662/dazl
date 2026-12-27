import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { POST } from '../../app/api/companies/renewal/route.ts'
import { pgDb, setDb, sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { readCompanyRenewal } from '../../lib/scan/company-renewal.ts'
import { setQuarantine } from '../../lib/scan/quarantine.ts'
import { deleteTenant, exportTenant } from '../../lib/tenant/lifecycle.ts'
import { domain, savedCompany } from './company-deal-fixture.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'

const raw = new Database(':memory:')
const schema = process.argv[2]
const workspaceRaw = schema ? null : new Database(':memory:')
const db = workspaceRaw ? sqliteDb(workspaceRaw) : pgDb({ connectionString: process.env.DAZL_TEST_PG_URL!, searchPath: schema })
try {
  migrateAllSqlite(raw)
  if (workspaceRaw) migrateAllSqlite(workspaceRaw)
  setScanDb(raw)
  setDb(db)
  const scans = sqliteDb(raw)
  await savedCompany(scans, 'seller')
  await savedCompany(scans, 'second')
  const owner = { id: 'seller', business_name: 'Test workspace' }
  const save = (fields: Record<string, unknown> = {}, origin = 'http://localhost') => POST(new NextRequest('http://localhost/api/companies/renewal', {
    method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', origin },
    body: JSON.stringify({ domain, tenantId: 'seller', renewalDate: '2027-02-20', ...fields }),
  }))
  setUser(null)
  assert.equal((await save()).status, 401)
  setUser({ ...owner, role: 'viewer' })
  assert.equal((await save()).status, 403)
  setUser(owner)
  assert.equal((await save({}, 'https://other.example')).status, 403)
  assert.equal((await save({ domain: 'not-saved.example' })).status, 404)
  assert.equal((await save({ renewalDate: '2027-02-29' })).status, 400)
  assert.equal(await readCompanyRenewal(db, 'seller', domain), null)
  const accepted = await save()
  assert.equal(accepted.status, 200)
  assert.deepEqual(await accepted.json(), { saved: true })
  setUser({ ...owner, id: 'second' })
  const switched = await save({ renewalDate: '2027-03-20' })
  assert.equal(switched.status, 409)
  assert.deepEqual(await switched.json(), { error: 'Your active workspace changed. Reload this page before saving.' })
  assert.equal(await readCompanyRenewal(db, 'seller', domain), '2027-02-20')
  assert.equal(await readCompanyRenewal(db, 'second', domain), null)
  assert.equal(await readCompanyRenewal(scans, 'seller', domain), null)

  await setQuarantine(scans, 'seller', 'seller', 'quarantine')
  await setQuarantine(scans, 'second', 'second', 'quarantine')
  assert.equal((await save({ tenantId: 'second' })).status, 404, 'a rejected lead alone cannot create a renewal')
  setUser(owner)
  assert.equal((await save({ renewalDate: '2027-03-20' })).status, 200, 'a recorded renewal remains editable')
  assert.deepEqual((await exportTenant(db, 'seller')).tables.company_renewals, [
    { tenant_id: 'seller', company_domain: domain, renewal_date: '2027-03-20' },
  ])
  assert.equal((await exportTenant(db, 'second')).tables.company_renewals, undefined)
  const erased = await deleteTenant(db, 'seller', { policy: { suppressions: 'erase' }, requestedBy: 'seller' })
  assert.equal(erased.state, 'completed')
  assert.equal(await readCompanyRenewal(db, 'seller', domain), null)
  assert.equal((await save()).status, 404)
} finally { raw.close(); await db.close() }
