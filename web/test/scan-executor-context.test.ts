import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { gatewayEnv, scanOf, withEnv, world } from './helpers/search-budget-world.ts'

gatewayEnv()
const { setDb, sqliteDb } = await import('../lib/db/client.ts')
const { migrateAllSqlite } = await import('../lib/db/sqlite-migrations.ts')
const { createPasswordUser, readBuyerProfile, writeBuyerProfile, writeSellerProfile } = await import('../lib/auth-db.ts')
const { writeAccountMarket } = await import('../lib/settings/search-market-store.ts')
const { runJob } = await import('../lib/scan/runner.ts')

const tenant = 'workspace-scan-store'
const query = 'Find manufacturers adding warehouse capacity'
const offer = 'Office bakery catering'
const previousBuyers = '{"summary":"Cafes buying pastries"}'
const env = { DATABASE_URL: 'postgres://fixture@127.0.0.1:1/other', DAZL_SCAN_SHARED_QUEUE: '0', SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0',
  DAZL_CHATGPT_TEST_USERS: undefined, DAZL_MASTER_KEY: undefined }

async function stores(t: TestContext, request: string) {
  const w = world({ companies: 1 })
  const scan = await scanOf(w, tenant, (raw, id) => {
    raw.prepare('UPDATE scan_jobs SET query = ?, offer = ?, icp = ?, icp_inferred = 0 WHERE id = ?').run(request, offer,
      JSON.stringify({ summary: request, who: ['Office Manager'], industries: [], where: [], sizes: [], signals: [], exclude: [] }), id)
  })
  const outside = new Database(':memory:')
  const scanDb = sqliteDb(scan.db), otherDb = sqliteDb(outside)
  t.after(() => { setDb(null); outside.close(); scan.db.close() })
  migrateAllSqlite(outside)
  for (const db of [scanDb, otherDb]) {
    await createPasswordUser({ id: tenant, email: 'buyer-profile@fixture.example', name: 'Dana Ruiz', business_name: 'Office Bakery', password_hash: 'unusable', salt: 'unusable' }, db)
    await writeSellerProfile(db, tenant, offer, '')
    await writeBuyerProfile(db, tenant, previousBuyers)
  }
  await writeAccountMarket(scanDb, tenant, { country: 'CH', language: 'fr' })
  await writeAccountMarket(otherDb, tenant, { country: 'BE', language: 'nl' })
  setDb(otherDb)
  return { scan, scanDb, otherDb, w }
}

test('#2259: Claude discovery takes the workspace market from the store that owns the scan', async t => {
  await withEnv({ ...env, DAZL_HERMES_SEARCH: '0' }, async () => {
    const { scan } = await stores(t, query)
    const markets: unknown[] = []
    const result = await runJob(scan.db, scan.job, { ...scan.deps, leadEngine: null, enrichImpl: null,
      discoverImpl: async (input) => {
        markets.push(input.market)
        return { leads: [], seen: [], usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_write_tokens: 0, requests: 1, searches: 0, usd: 0.001 },
          stop: 'end_turn', model: 'claude-haiku-4-5', note: null }
      } })
    assert.equal(result, 'done')
    assert.ok(markets.length > 0)
    for (const market of markets) assert.deepEqual(market, { country: 'CH', language: 'fr' })
  })
})

test('#2259: the fallback search uses the market of the store that owns the scan', async t => {
  await withEnv({ ...env, DAZL_HERMES_SEARCH: '0', TINYFISH_ENABLED: '1', TINYFISH_API_KEY: 'fixture' }, async () => {
    const { scan } = await stores(t, query)
    const markets: Array<[string | null, string | null]> = []
    const fencedFetch = globalThis.fetch
    const fetchSearch: typeof fetch = async (input, init) => {
      const url = new URL(String(input))
      if (url.hostname !== 'api.search.tinyfish.ai') return fencedFetch(input, init)
      markets.push([url.searchParams.get('location'), url.searchParams.get('language')])
      return Response.json({ results: [] })
    }
    t.mock.method(globalThis, 'fetch', fetchSearch)
    const provider = { complete: async () => JSON.stringify(['manufacturers adding warehouse capacity']), research: async () => ({ text: '[]', citedUrls: [] }) }
    await runJob(scan.db, scan.job, { ...scan.deps, discover: false, providers: { anthropic: provider, openai: provider }, score: false, judge: null })
    assert.ok(markets.length > 0)
    for (const market of markets) assert.deepEqual(market, ['CH', 'fr'])
  })
})

test('#2259: discovery updates who buys in the store that owns the scan without touching the other copy', async t => {
  await withEnv({ ...env, DAZL_HERMES_SEARCH: '1', DAZL_BUYER_QUALIFY: '0' }, async () => {
    const { scan, scanDb, otherDb, w } = await stores(t, 'Find offices in Oakville, Ontario')
    t.mock.method(globalThis, 'fetch', w.fetch)
    assert.equal(await runJob(scan.db, scan.job, { ...scan.deps, leadEngine: null }), 'done')
    const profile = await readBuyerProfile(scanDb, tenant)
    assert.ok(profile)
    const saved = JSON.parse(profile) as { industries: string[]; who: string[] }
    assert.deepEqual([saved.industries, saved.who], [['offices'], ['Office Manager']])
    assert.equal(await readBuyerProfile(otherDb, tenant), previousBuyers)
  })
})
