import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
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
  // #2124: a failed search whose step lost its answer was not charged to the person, so it runs again like any other failure
  db.prepare('UPDATE scan_jobs SET status=?,error=?').run('failed','accounting_uncertain')
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'bakery Mississauga',offer:'Wholesale bread'})
  // A search saved without an offer (a watch run, an older search) is sent without one, so POST /api/scan gives it the
  // offer a new search with the same request gets instead of storing the workspace's offer as reviewed for it.
  db.prepare('UPDATE scan_jobs SET error=?,offer=NULL,seller=NULL').run('source_error')
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'bakery Mississauga'})
  db.prepare("UPDATE scan_jobs SET offer=''").run()
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'bakery Mississauga'})
  for (const query of [null, '']) {
    db.prepare('UPDATE scan_jobs SET query=?,offer=?').run(query,'Wholesale bread')
    await assert.rejects(()=>retrySearchBody(db,'owner',id),/original_request_missing/,'a search saved without its request has nothing to run again')
  }
  db.close()
})

test('#2124 an older search saved with only its profile line is retried with that line\'s offer, never its website', async () => {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE scan_jobs (id TEXT, user_id TEXT, status TEXT, error TEXT, query TEXT, offer TEXT, seller TEXT)')
  const id='c'.repeat(24)
  const put=(query:string,seller:string|null)=>{db.prepare('DELETE FROM scan_jobs').run();db.prepare('INSERT INTO scan_jobs VALUES (?,?,?,?,?,?,?)').run(id,'owner','failed','accounting_uncertain',query,null,seller)}
  put('bakeries in Fixtureville opening a second shop','Wholesale bread - https://bread.example')
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'bakeries in Fixtureville opening a second shop',offer:'Wholesale bread'})
  // a line too long to be an offer used to reach POST /api/scan whole and be refused; its offer part fits
  const long = 'Wholesale bread and pastry delivery for independent cafes, hotels and caterers across the region, with same-day orders'
  put('cafes in Fixtureville',`${long} - https://${'bakery-'.repeat(20)}example.test`)
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'cafes in Fixtureville',offer:long})
  // a request that names another offer than the recorded line never had one of its own: no offer is sent for it
  put('Selling CRM setup to bakeries in Fixtureville','Wholesale bread - https://bread.example')
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'Selling CRM setup to bakeries in Fixtureville'})
  // a recorded line cut inside a parenthesis is not an offer either
  put('cafes in Fixtureville','Wholesale bread (and pastry')
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'cafes in Fixtureville'})
  // a revised request is read against the line too: one that names another offer is sent without the line's
  db.prepare('UPDATE scan_jobs SET error=?,seller=?').run('buyer_intent_unresolved','Wholesale bread - https://bread.example')
  assert.deepEqual(await retrySearchBody(db,'owner',id,'Selling CRM setup to bakeries in Fixtureville'),{query:'Selling CRM setup to bakeries in Fixtureville'})
  assert.deepEqual(await retrySearchBody(db,'owner',id,'bakeries in Fixtureville opening a second shop'),{query:'bakeries in Fixtureville opening a second shop',offer:'Wholesale bread'})
  db.close()
})

test('retry carries the buyer profile and the spending controls the original search was started with', async () => {
  const db = new Database(':memory:')
  db.exec('CREATE TABLE scan_jobs (id TEXT, user_id TEXT, status TEXT, error TEXT, query TEXT, offer TEXT, seller TEXT, icp TEXT, run_budget TEXT)')
  const id='b'.repeat(24), icp={summary:'Offices with 20+ staff in Fixtureville',who:['Office Manager'],industries:[],sizes:[],where:['Fixtureville'],signals:[],exclude:['fixture shops']}
  const put=(budget:string|null,profile:string|null)=>{db.prepare('DELETE FROM scan_jobs').run();db.prepare('INSERT INTO scan_jobs VALUES (?,?,?,?,?,?,?,?,?)').run(id,'owner','failed','source_error','offices Fixtureville','Fixture cakes',null,profile,budget)}
  put('{"paid_fallback":false,"credit_enrichment":false,"judge":false,"max_usd":0.7,"discovery_source":"company_first_v1"}',JSON.stringify(icp))
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'offices Fixtureville',offer:'Fixture cakes',icp,budget:{paid_fallback:false,credit_enrichment:false,judge:false,max_usd:0.7}},'the controls a person can set are kept; dazl\'s own marks are not sent back')
  const store = sqliteDb(db)
  let reads = 0
  const failing = { ...store, get: (...args: Parameters<typeof store.get>) => {
    if (++reads === 1) throw new Error('busy')
    return store.get(...args)
  } }
  await assert.rejects(retrySearchBody(failing as typeof store, 'owner', id), /original_controls_unavailable/)
  assert.equal(reads, 1, 'never repeat an unsuccessful read with fewer columns')
  put(null,null)
  assert.deepEqual(await retrySearchBody(db,'owner',id),{query:'offices Fixtureville',offer:'Fixture cakes'},'nothing was set: nothing is added')
  put('{"discovery_source":"company_first_v1"}','not json')
  await assert.rejects(retrySearchBody(db,'owner',id), /original_controls_unavailable/)
  put('{"first5":true,"paid_fallback":true,"max_usd":-1,"judge":false}',null)
  await assert.rejects(retrySearchBody(db,'owner',id), /original_controls_unavailable/)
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

test('only an unclear request can be revised and it retains the tenant offer, exclusions and ceiling', async () => {
  const db = new Database(':memory:')
  try {
    const id='4'.repeat(24)
    const query='Trouver des équipes en France, sauf au Canada'
    const revised='Équipes en France qui embauchent cette année, sauf au Canada'
    const icp={summary:'Équipes en France',exclude:['Canada']}
    const budget={credit_enrichment:false,max_usd:0.25}
    db.exec('CREATE TABLE scan_jobs (id TEXT,user_id TEXT,status TEXT,error TEXT,query TEXT,offer TEXT,seller TEXT,icp TEXT,run_budget TEXT)')
    db.prepare('INSERT INTO scan_jobs VALUES (?,?,?,?,?,?,?,?,?)').run(id,'owner','failed','buyer_intent_unresolved',query,'Training',null,JSON.stringify(icp),JSON.stringify(budget))
    assert.deepEqual(await retrySearchBody(db,'owner',id,revised), {query:revised,offer:'Training',icp,budget})
    assert.equal(await retrySearchBody(db,'other',id,revised), null)
    await assert.rejects(retrySearchBody(db,'owner',id),/invalid_revision/)
    for(const bad of [query,'  ','x'.repeat(601),null,{},false]) await assert.rejects(retrySearchBody(db,'owner',id,bad),/invalid_revision/)
    const save=db.prepare('UPDATE scan_jobs SET run_budget=?')
    save.run('{"first5":true}')
    assert.deepEqual(await retrySearchBody(db,'owner',id,revised), {query:revised,offer:'Training',icp})
    for (const badBudget of ['{', '{"max_usd":"2","judge":false}', '{"credit_enrichment":true}']) {
      save.run(badBudget)
      await assert.rejects(retrySearchBody(db,'owner',id,revised),/original_controls_unavailable/)
    }
    save.run(JSON.stringify(budget))
    for(const error of ['cancelled','source_error','accounting_uncertain','accounting_failed']) {
      db.prepare('UPDATE scan_jobs SET error=?').run(error)
      await assert.rejects(retrySearchBody(db,'owner',id,revised),/invalid_revision/)
    }
    db.exec("UPDATE scan_jobs SET error='buyer_intent_unresolved'; ALTER TABLE scan_jobs DROP COLUMN run_budget")
    await assert.rejects(retrySearchBody(db,'owner',id,revised),/original_controls_unavailable/)
  } finally { db.close() }
})

test('a replay cannot overwrite the workspace offer and cannot be forged over HTTP', async () => {
  const { historicalSearch, isHistoricalSearch } = await import('../lib/scan/retry-same-search.ts')
  const request = new Request('https://fixture.test/api/scan', {method:'POST',headers:{'Idempotency-Key':'retry:old'},body:'{"historical":true}'})
  assert.equal(isHistoricalSearch(request), false)
  assert.equal(isHistoricalSearch(historicalSearch(request)), true)
  assert.equal(isHistoricalSearch(request.clone()), false)
})

test('#2124 a settled search that could not save its results cannot be replayed or revised', async t => {
  const db = new Database(':memory:')
  t.after(() => db.close())
  const id = 'f'.repeat(24)
  db.exec('CREATE TABLE scan_jobs (id TEXT, user_id TEXT, status TEXT, error TEXT, query TEXT, offer TEXT, seller TEXT, icp TEXT, run_budget TEXT)')
  db.prepare("INSERT INTO scan_jobs VALUES (?, 'owner', 'failed', 'discovery_save_failed', 'dentists in Oakville', 'supplies', NULL, NULL, NULL)").run(id)
  for (const revision of [undefined, 'dental clinics in Oakville']) {
    await assert.rejects(retrySearchBody(db, 'owner', id, revision), /discovery_save_failed/)
    assert.equal(await retrySearchBody(db, 'other', id, revision), null)
  }
})
