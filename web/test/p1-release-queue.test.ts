// Several releases share one search queue: the live one, the previous one kept for rollback, a candidate under test.
// Only the live release may run an ordinary search; any other release runs only the searches tagged for its own build.
// And every search records the build that actually ran it, so a scorecard row can say which build it measured.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { Db } from '../lib/db/client.ts'
import { DbQueue } from '../lib/queue/db.ts'
import { kickSharedScanQueue, type ClaimedScan } from '../lib/queue/scan-claimer.ts'
import { createJob, finishJob } from '../lib/scan/store-db.ts'
import { isLiveRelease, runOnTag } from '../lib/ops/release-role.ts'
import { bothEngines } from './helpers/engines.ts'

const A = 'a'.repeat(32), B = 'b'.repeat(32)
const LIVE = '1'.repeat(40), CANDIDATE = '2'.repeat(40), PREVIOUS = '3'.repeat(40)
const until = async (cond: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 5)) } }

async function seed(db: Db) {
  for (const t of [A, B]) await db.run("INSERT INTO tenant_llm_keys (tenant_id, vendor, ciphertext, last4, validated_at, created_at) VALUES (?, 'anthropic', 'x', '1234', 1, 1)", [t])
  return async (tenant: string, runOn: string | null) => {
    const id = await createJob(db, tenant, { business_name: 'Co', industry: 'any', location: 'Anywhere' })
    if (runOn) await db.run('UPDATE scan_jobs SET run_on = ? WHERE id = ?', [runOn, id])
    return id
  }
}
function release(db: Db, role: { live: boolean; build: string | null }) {
  let inFlight = 0
  const ran: string[] = []
  const deps = {
    queue: db, domain: db, leaseSeconds: 60, role, perTenantInFlight: 8, log: () => {},
    slots: { available: () => inFlight < 10, acquire: () => { inFlight++ }, release: () => { inFlight-- } },
    onCrash: () => {},
    run: async (j: ClaimedScan) => { ran.push(j.id); return (await finishJob(db, j, { status: 'done', error: null })).owned ? 'done' as const : 'failed' as const },
  }
  return { ran, kick: async () => { await kickSharedScanQueue(deps); await until(() => inFlight === 0) } }
}
const row = async (db: Db, id: string) => (await db.get<{ status: string; ran_on: string | null }>('SELECT status, ran_on FROM scan_jobs WHERE id = ?', [id]))!

bothEngines('a candidate never takes a customer search, the live release never takes a candidate search, and each search records the build that ran it', async ({ db }) => {
  const job = await seed(db)
  const customer = await job(A, null), gate = await job(B, CANDIDATE)
  const candidate = release(db, { live: false, build: CANDIDATE }), previous = release(db, { live: false, build: PREVIOUS }), live = release(db, { live: true, build: LIVE })

  // the release kept for rollback and the candidate both look first: the customer's search is not theirs
  await previous.kick(); await candidate.kick()
  assert.deepEqual(previous.ran, [], 'the previous release runs nothing')
  assert.deepEqual(candidate.ran, [gate], 'the candidate runs only the search tagged for its build')
  assert.equal((await row(db, customer)).status, 'pending', 'the customer search is still waiting for the live release')
  assert.deepEqual(await row(db, gate), { status: 'done', ran_on: CANDIDATE })

  await live.kick()
  assert.deepEqual(live.ran, [customer])
  assert.deepEqual(await row(db, customer), { status: 'done', ran_on: LIVE })
})

bothEngines('the live release leaves a search tagged for another build alone, and its queue item stays claimable by that build', async ({ db }) => {
  const job = await seed(db)
  const gate = await job(A, CANDIDATE), own = await job(B, LIVE)
  const live = release(db, { live: true, build: LIVE })
  await live.kick(); await live.kick()
  assert.deepEqual(live.ran, [own], 'a search tagged for the live build itself is run by it')
  assert.equal((await row(db, gate)).status, 'pending')
  const item = await new DbQueue(db).get(gate)
  assert.ok(!item || (item.status === 'pending' && item.attempts === 0), 'never claimed and handed back: no attempt was spent on it')
  const candidate = release(db, { live: false, build: CANDIDATE })
  await candidate.kick()
  assert.deepEqual(candidate.ran, [gate])
})

test('which release is live is read from the link the deploy switches; with no link a single instance is the live one', () => {
  const real = (p: string) => ({ '/srv/current': '/srv/rel-b', '/srv/rel-a': '/srv/rel-a', '/srv/rel-b': '/srv/rel-b' } as Record<string, string>)[p] ?? (() => { throw new Error('ENOENT') })()
  assert.equal(isLiveRelease({}, real), true)
  assert.equal(isLiveRelease({ DAZL_LIVE_LINK: '/srv/current', DAZL_RELEASE: '/srv/rel-b' }, real), true)
  assert.equal(isLiveRelease({ DAZL_LIVE_LINK: '/srv/current', DAZL_RELEASE: '/srv/rel-a' }, real), false)
  // a link that cannot be read names no live release: refusing every search would be an outage of its own
  assert.equal(isLiveRelease({ DAZL_LIVE_LINK: '/srv/missing', DAZL_RELEASE: '/srv/rel-a' }, real), true)
  assert.equal(runOnTag({ DAZL_LIVE_LINK: '/srv/current', DAZL_RELEASE: '/srv/rel-b', DAZL_COMMIT_SHA: CANDIDATE }, real), null, 'the live release tags nothing')
})

test('a search asked of a release that is not live is tagged in the transaction that creates it', () => {
  const route = readFileSync(new URL('../app/api/scan/route.ts', import.meta.url), 'utf8')
  const created = route.indexOf('else createJob(db, user.tenantId, { id: jid, business_name, industry, location }, runBudget)')
  const tagged = route.indexOf("if (reserved) db.prepare('UPDATE scan_jobs SET run_on = ? WHERE id = ? AND user_id = ?').run(reserved, jid, user.tenantId)")
  const bound = route.indexOf('if (operation) yield* bindOperationKey(')
  assert.ok(created > 0 && tagged > created && bound > tagged, 'tagged right after the row is created, inside the admission transaction')
})
