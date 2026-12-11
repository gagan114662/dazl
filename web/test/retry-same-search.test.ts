import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { retrySearchBody } from '../lib/scan/retry-same-search.ts'

test('retry retains the original offer and query, not the current profile', () => {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE scan_jobs (id TEXT, user_id TEXT, status TEXT, error TEXT, query TEXT, offer TEXT, seller TEXT)')
  const id='a'.repeat(24)
  db.prepare('INSERT INTO scan_jobs VALUES (?,?,?,?,?,?,?)').run(id,'owner','failed','source_error','bakery Mississauga','Wholesale bread',null)
  assert.deepEqual(retrySearchBody(db,'owner',id),{query:'bakery Mississauga',offer:'Wholesale bread'})
  assert.equal(retrySearchBody(db,'other',id),null,'other tenants cannot read or retry this search')
  db.prepare('UPDATE scan_jobs SET status=?').run('running')
  assert.throws(()=>retrySearchBody(db,'owner',id),/still_running/)
  db.prepare('UPDATE scan_jobs SET status=?,error=?').run('failed','accounting_uncertain')
  assert.throws(()=>retrySearchBody(db,'owner',id),/uncertain_cost/)
  db.prepare('UPDATE scan_jobs SET error=?,offer=NULL,seller=NULL').run('source_error')
  assert.throws(()=>retrySearchBody(db,'owner',id),/original_offer_missing/)
  db.close()
})
