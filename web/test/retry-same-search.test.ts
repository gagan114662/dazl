import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { retrySearchBody } from '../lib/scan/retry-same-search.ts'

test('retry retains the original offer and query, not the current profile', async () => {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE scan_jobs (id TEXT, user_id TEXT, status TEXT, error TEXT, query TEXT, offer TEXT, seller TEXT)')
  const id='a'.repeat(24)
  db.prepare('INSERT INTO scan_jobs VALUES (?,?,?,?,?,?,?)').run(id,'owner','failed','source_error','bakery Mississauga','Wholesale bread',null)
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'bakery Mississauga',offer:'Wholesale bread'})
  assert.equal(await retrySearchBody(db,'other',id),null,'other tenants cannot read or retry this search')
  db.prepare('UPDATE scan_jobs SET status=?').run('running')
  await assert.rejects(()=>retrySearchBody(db,'owner',id),/still_running/)
  db.prepare('UPDATE scan_jobs SET status=?,error=?').run('failed','accounting_uncertain')
  await assert.rejects(()=>retrySearchBody(db,'owner',id),/uncertain_cost/)
  db.prepare('UPDATE scan_jobs SET error=?,offer=NULL,seller=NULL').run('source_error')
  await assert.rejects(()=>retrySearchBody(db,'owner',id),/original_offer_missing/)
  db.close()
})

test('retry carries the buyer profile and the spending controls the original search was started with', async () => {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE scan_jobs (id TEXT, user_id TEXT, status TEXT, error TEXT, query TEXT, offer TEXT, seller TEXT, icp TEXT, run_budget TEXT)')
  const id='b'.repeat(24), icp={summary:'Offices with 20+ staff in Fixtureville',who:['Office Manager'],industries:[],sizes:[],where:['Fixtureville'],signals:[],exclude:['fixture shops']}
  const put=(budget:string|null,profile:string|null)=>{db.prepare('DELETE FROM scan_jobs').run();db.prepare('INSERT INTO scan_jobs VALUES (?,?,?,?,?,?,?,?,?)').run(id,'owner','failed','source_error','offices Fixtureville','Fixture cakes',null,profile,budget)}
  put('{"paid_fallback":false,"credit_enrichment":false,"judge":false,"max_usd":0.7,"discovery_source":"company_first_v1"}',JSON.stringify(icp))
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'offices Fixtureville',offer:'Fixture cakes',icp,budget:{paid_fallback:false,credit_enrichment:false,judge:false,max_usd:0.7}},'the controls a person can set are kept; dazl\'s own marks are not sent back')
  put(null,null)
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'offices Fixtureville',offer:'Fixture cakes'},'nothing was set: nothing is added')
  put('{"discovery_source":"company_first_v1"}','not json')
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'offices Fixtureville',offer:'Fixture cakes'},'only dazl\'s own mark, and an unreadable profile: the plain search')
  put('{"first5":true,"paid_fallback":true,"max_usd":-1,"judge":false}',null)
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'offices Fixtureville',offer:'Fixture cakes',budget:{judge:false}},'a control is only ever passed in the form a new search accepts')
  db.close()
})

test('a stored buyer profile goes back in whole: a new search accepts it without cutting anything', async () => {
  const { normalizeIcp, icpLoss } = await import('../lib/scan/icp.ts')
  for (const typed of [
    {summary:'Offices with 20+ staff in Fixtureville',who:['Office Manager'],industries:[],sizes:[],where:['Fixtureville'],signals:[],exclude:['fixture shops']},
    {summary:'Clinics in Fixtureville',who:['Practice Manager'],industries:['Clinics'],sizes:['1-10 employees'],where:['Fixtureville'],signals:['opening a second site'],exclude:[],country:'CA',language:'en',window_days:90},
  ]) {
  const stored = normalizeIcp(typed)
  assert.ok(stored)
  assert.deepEqual(icpLoss(JSON.parse(JSON.stringify(stored))), [])
  assert.deepEqual(normalizeIcp(JSON.parse(JSON.stringify(stored))), stored)
  }
})
