import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { bothEngines } from './helpers/engines.ts'
import { countActiveJobs } from '../lib/scan/store-db.ts'
import { countActiveJobs as countSqliteJobs } from '../lib/scan/store.ts'

bothEngines('a still-running job retains its admission slot until a guarded terminal transition', async ({ db, raw }) => {
  const tenant = 'e'.repeat(32), now = Math.floor(Date.now() / 1000)
  await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts,claimed_at) VALUES (?,?,?,?,?,'running',1,?)", ['old-running', tenant, 'Seller', 'food', 'Toronto', now - 601])
  assert.equal(await countActiveJobs(db, tenant, now), 1, 'age alone is not proof that paid work stopped')
  if (raw) assert.equal(countSqliteJobs(raw, tenant), 1)
})
test('writing a message cannot silently manufacture source-review confirmation', () => {
  const source = readFileSync(new URL('../app/app/leads/leads-client.tsx', import.meta.url), 'utf8')
  assert.equal(/async function approveLeadOneClick[\s\S]*?human_confirmed_at:/.test(source), false, 'no fabricated source-review confirmation')
  assert.match(source, /I reviewed the source - use for drafting/)
})
