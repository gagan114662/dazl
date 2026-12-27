import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { POST } from '../../app/api/companies/deal/route.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { domain, savedCompany, terms } from './company-deal-fixture.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'

const raw = new Database(':memory:')
try {
  migrateAllSqlite(raw)
  setScanDb(raw)
  const db = sqliteDb(raw)
  await savedCompany(db, 'seller')
  await savedCompany(db, 'second')
  const save = (stage: string) => POST(new NextRequest('http://localhost/api/companies/deal', {
    method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', origin: 'http://localhost' },
    body: JSON.stringify({ ...terms, create: true, stage, domain, tenantId: 'seller' }),
  }))
  setUser({ id: 'seller', business_name: 'Test workspace' })
  assert.equal((await save('Discovery')).status, 200)
  const competing = await save('Proposal')
  assert.equal(competing.status, 409)
  assert.deepEqual((await competing.json()).current, terms)
  setUser({ id: 'second', business_name: 'Test workspace' })
  const switched = await save('Proposal')
  assert.equal(switched.status, 409)
  assert.equal((await switched.json()).current, undefined)
  assert.deepEqual(raw.prepare('SELECT tenant_id, stage FROM company_deals').all(), [{ tenant_id: 'seller', stage: 'Discovery' }])
} finally { raw.close() }
