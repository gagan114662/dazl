import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { register } from 'node:module'
import Database from 'better-sqlite3'
import { createPasswordUser, readBuyerProfile, readSellerProfile, writeBuyerProfile, writeSellerProfile } from '../lib/auth-db.ts'
import { setDb, sqliteDb, type Db } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { buyersFromPlan, saveSearchBuyers, saveTypedOffer } from '../lib/scan/typed-offer.ts'
import { gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'

const tenant = 'oakville-office-bakery'
const business = 'Oakville Office Bakery'
const website = 'https://oakville-bakery.example.test'
const offer = 'Office bakery catering'
const previousOffer = 'Wholesale bread for independent grocers'
const previousBuyers = '{"summary":"Independent grocers"}'

async function seedProfile(db: Db, sells = previousOffer) {
  assert.equal(await createPasswordUser({ id: tenant, email: 'owner@oakville-bakery.example.test', name: 'Dana Ruiz',
    business_name: business, password_hash: 'unusable', salt: 'unusable' }, db), 'created')
  await writeSellerProfile(db, tenant, sells, website)
  await writeBuyerProfile(db, tenant, previousBuyers)
}

async function profile(t: TestContext, sells?: string) {
  const raw = new Database(':memory:')
  t.after(() => raw.close())
  migrateAllSqlite(raw)
  const db = sqliteDb(raw)
  await seedProfile(db, sells)
  return { raw, db }
}

test('a new "What you sell" typed with a search replaces the old profile line and keeps the website', async t => {
  const { db } = await profile(t)
  assert.equal(await saveTypedOffer(db, tenant, '  Wholesale bread and pastries\n for offices  '), true)
  assert.deepEqual(await readSellerProfile(db, tenant), { sells: 'Wholesale bread and pastries for offices', website })
})

test('the same line is not rewritten, a too-short one is never saved, a long one is cut to the profile limit', async t => {
  const { db } = await profile(t, offer)
  assert.equal(await saveTypedOffer(db, tenant, offer), false)
  assert.equal(await saveTypedOffer(db, tenant, 'ab'), false)
  assert.deepEqual(await readSellerProfile(db, tenant), { sells: offer, website })
  const long = 'Wholesale bread and pastries for corporate offices, school cafeterias, event venues, community centres, local hotels, independent restaurants and workplace catering teams'
  assert.equal(await saveTypedOffer(db, tenant, long), true)
  assert.deepEqual(await readSellerProfile(db, tenant), { sells: long.slice(0, 150).trim(), website })
})

test('the search route saves the typed offer after the search is admitted, only for someone allowed to edit the profile', async t => {
  register('./helpers/scan-route-loader.mjs', import.meta.url)
  const [{ NextRequest }, { POST }, { setScanDb, setUser }] = await Promise.all([
    import('next/server'), import('../app/api/scan/route.ts'), import('./helpers/tenant-route-db.ts'),
  ])
  for (const role of ['operator', 'owner'] as const) await t.test(role, async sub => {
    const { raw, db } = await profile(sub)
    const master = randomBytes(32)
    sub.after(() => { setUser(null); setDb(null) })
    await withEnv({ DAZL_MASTER_KEY: master.toString('base64'), DAZL_COMPANY_FIRST_TENANT_ID: undefined }, async () => {
      saveKey(raw, tenant, 'anthropic', 'sk-ant-fixture', master)
      setScanDb(raw)
      setUser({ id: tenant, business_name: business, role })
      // A write made before admission raises instead of changing the profile.
      raw.exec(`CREATE TRIGGER require_admitted_search BEFORE UPDATE OF sells ON users
        WHEN NOT EXISTS (SELECT 1 FROM scan_jobs WHERE user_id = OLD.id AND status = 'pending')
        BEGIN SELECT RAISE(ABORT, 'no admitted search'); END`)
      const response = await POST(new NextRequest('http://localhost/api/scan', { method: 'POST',
        headers: { 'content-type': 'application/json', host: 'localhost' },
        body: JSON.stringify({ query: 'Find offices in Oakville, Ontario', offer }) }))
      assert.equal(response.status, 202, await response.clone().text())
      const { job_id } = await response.json() as { job_id: string }
      assert.deepEqual(await db.get('SELECT status, offer FROM scan_jobs WHERE id = ? AND user_id = ?', [job_id, tenant]), { status: 'pending', offer })
      assert.deepEqual(await readSellerProfile(db, tenant), { sells: role === 'owner' ? offer : previousOffer, website })
    })
  })
})

const plan = { buyer_types: ['Corporate office (20+ staff)', 'Event planning company', 'Wedding and event venue', 'School'], buyer_contacts: ['Office manager', 'Event coordinator'], location: 'Oakville, Ontario, Canada' }

test('"Who buys" is rebuilt from the search plan for what the business sells', () => {
  const b = buyersFromPlan(plan)
  assert.ok(b)
  assert.equal(b.summary, 'Corporate office (20+ staff); Event planning company; Wedding and event venue; School')
  assert.deepEqual(b.who, ['Office manager', 'Event coordinator'])
  assert.deepEqual(b.industries, plan.buyer_types)
  assert.deepEqual(b.where, ['Oakville, Ontario, Canada'])
  assert.doesNotMatch(JSON.stringify(b), /B2B|outbound sales|Founder/)
  assert.equal(buyersFromPlan({ buyer_types: [], buyer_contacts: ['Office manager'], location: '' }), null, 'no buyer types: the old profile is left alone')
})

test('the profile buyers are replaced only when the search sells the profile’s own line', async t => {
  const { db } = await profile(t, offer)
  assert.equal(await saveSearchBuyers(db, tenant, 'Managed IT support', plan), false)
  assert.equal(await saveSearchBuyers(db, tenant, null, plan), false)
  assert.equal(await readBuyerProfile(db, tenant), previousBuyers)
  assert.equal(await saveSearchBuyers(db, tenant, offer, plan), true)
  const stored = await readBuyerProfile(db, tenant)
  assert.ok(stored)
  assert.equal(JSON.parse(stored).summary, 'Corporate office (20+ staff); Event planning company; Wedding and event venue; School')
})

test('the search hands its plan to the profile and a failed save never fails the search', async t => {
  await withEnv({ DAZL_HERMES_SEARCH: '1', DAZL_BUYER_QUALIFY: '0', SITECRAWL_ENABLED: '0',
    NEWS_SEARCH_ENABLED: '0', DATABASE_URL: undefined, DAZL_SCAN_SHARED_QUEUE: '0', DAZL_CHATGPT_TEST_USERS: undefined,
    DAZL_MASTER_KEY: undefined, HERMES_GATEWAY_URL: undefined, HERMES_SEARCH_URL: undefined, DAZL_HERMES_GATEWAY_TOKEN: undefined,
    DAZL_BUYER_RESEARCH_AGENT: undefined, DAZL_BUYER_FIT_CHECK: undefined, HERMES_COMPLETION_BACKOFF_MS: undefined }, async () => {
    gatewayEnv()
    const { runJob } = await import('../lib/scan/runner.ts')
    const w = world({ companies: 1 })
    const scan = await scanOf(w, tenant, (raw, id) => {
      raw.prepare('UPDATE scan_jobs SET query = ?, offer = ? WHERE id = ?').run('Find offices in Oakville, Ontario', offer, id)
    })
    t.after(() => scan.db.close())
    const db = sqliteDb(scan.db)
    await seedProfile(db, offer)
    scan.db.exec(`CREATE TRIGGER refuse_buyer_profile BEFORE UPDATE OF buyer_profile ON users
      BEGIN SELECT RAISE(ABORT, 'buyer profile unavailable'); END`)
    t.mock.method(globalThis, 'fetch', w.fetch)
    const warn = t.mock.method(console, 'warn')
    assert.equal(await runJob(scan.db, scan.job, { ...scan.deps, leadEngine: null }), 'done')
    assert.ok(warn.mock.calls.some(({ arguments: args }) => args[0] === JSON.stringify({ type: 'buyer_profile_not_saved', job_id: scan.id })))
    assert.equal(await readBuyerProfile(db, tenant), previousBuyers)
    assert.deepEqual(scan.leads().map(lead => lead.company), [w.docs[0].title])
  })
})
