import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { POST } from '../../app/api/companies/renewal/route.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { readCompanyRenewal } from '../../lib/scan/company-renewal.ts'
import { domain, savedCompany } from './company-deal-fixture.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'

const raw = new Database(':memory:')
try {
  migrateAllSqlite(raw)
  setScanDb(raw)
  const db = sqliteDb(raw)
  await savedCompany(db, 'seller')
  await savedCompany(db, 'second')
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
} finally { raw.close() }
