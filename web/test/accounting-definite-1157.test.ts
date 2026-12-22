// #1157 part 3: a scan stopped as accounting_uncertain gives a definite answer, never "a paid step may already have been
// billed". dazl cannot read Anthropic's per-request billing, so dazl's own ledger counts the interrupted paid step at the
// amount reserved for it (readUncertainHold). Since #2124 that ledger amount is dazl's cost, not the person's: the stopped
// scan says the person was not charged. Unchanged: the step is never re-run automatically.
// Ledger shape from a staging run read for this issue: llm.anthropic, US$0.084666 reserved, never settled.
import test from 'node:test'
import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { createJob } from '../lib/scan/store-db.ts'
import { readScanStatus } from '../lib/scan/status-read-service.ts'
import { readUncertainHold } from '../lib/scan/status-reads.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'

const HEDGE = /may (already )?have been billed|may have been charged|cannot tell|not sure/i
const stopped = (extra: Record<string, unknown> = {}) => scanOutcome({ id: 'j', status: 'failed', error: 'accounting_uncertain', ...extra } as never)

test('#1157 #2124 accounting_uncertain: a definite answer that the person was not charged, never a hedge or a billed amount', () => {
  const o = stopped({ uncertain_usd: 0.084666, uncertain_steps: 1 })
  assert.equal(o.kind, 'stopped')
  assert.equal(o.label, 'Stopped after an interruption')
  assert.match(o.detail ?? '', /dazl didn't charge you for this search\./)
  assert.doesNotMatch(`${o.label} ${o.detail}`, /\$0\.08|counted as billed|against your limits/)
  assert.match(o.detail ?? '', /did not run that step again/)   // the no-re-run rule is unchanged
  assert.doesNotMatch(`${o.label} ${o.detail}`, HEDGE)
  assert.doesNotMatch(`${o.label} ${o.detail}`, /found no companies|zero|nothing matches/i)
})

test('#1157 #2124 accounting_uncertain: amount not readable still answers definitely; trial and named-source variants', () => {
  const unread = stopped()
  assert.equal(unread.label, 'Stopped after an interruption')
  assert.doesNotMatch(`${unread.label} ${unread.detail}`, HEDGE)
  assert.match(stopped({ uncertain_usd: 0.084666, funded_by: 'trial', trial_attempt_restored: true }).detail ?? '', /You weren't charged, and it didn't use a free search\./)
  const src = stopped({ uncertain_usd: 0.0023, uncertain_steps: 1, failed_sources: ['search:anthropic'] })
  assert.equal(src.kind, 'failed')
  assert.equal(src.label, 'Failed - Web research with your AI key had an error')
  assert.doesNotMatch(`${src.label} ${src.detail}`, HEDGE)
})

bothEngines('#1157 the ledger keeps the still-reserved amount of the stopped scan (prod ledger shape), owner-scoped', async ({ db }) => {
  const job = await createJob(db, 'A', { business_name: 'b', industry: 'manufacturing', location: 'Bangalore' }, '{}')
  await db.run("UPDATE scan_jobs SET status = 'running', claimed_at = 1000, attempts = 1 WHERE id = ?", [job])
  const ins = "INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, NULL, ?, ?)"
  await db.run(ins, ['m1', 'A', job, 'llm.anthropic', 0.0211, 0.0019, 'settled', 1001, 1003])
  await db.run(ins, ['s1', 'A', job, 'tinyfish.search', 0, 0, 'settled', 1004, 1006])
  await db.run(ins, ['m2', 'A', job, 'llm.anthropic', 0.084666, null, 'reserved', 1008, null])
  await db.run(ins, ['x1', 'B', job, 'llm.anthropic', 5, null, 'reserved', 1009, null])   // another tenant's row is never read
  await db.run("UPDATE scan_jobs SET status = 'failed', error = 'accounting_uncertain', finished_at = 2213, claimed_at = NULL WHERE id = ?", [job])
  // dazl's ledger counts A's still-reserved step at its reserve; B's row on the same job id is never read
  assert.deepEqual(await readUncertainHold(db, 'A', job), { usd: 0.084666, steps: 1 })
  const s = await readScanStatus(db, 'A', job)
  assert.equal((s?.outcome as { label: string }).label, 'Stopped after an interruption')
  assert.doesNotMatch(JSON.stringify(s?.outcome), HEDGE)
})

// Council: paid calls run in parallel (judge calls), so a crash can leave several reserved rows. The ledger counts them.
bothEngines('#1157 two still-reserved paid calls: the ledger counts two steps and their total, never one', async ({ db }) => {
  const job = await createJob(db, 'A', { business_name: 'b', industry: 'manufacturing', location: 'Bangalore' }, '{}')
  await db.run("UPDATE scan_jobs SET status = 'running', claimed_at = 1000, attempts = 1 WHERE id = ?", [job])
  const ins = "INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) VALUES (?, 'A', ?, 1, 'llm.anthropic', ?, NULL, 'reserved', NULL, ?, NULL)"
  await db.run(ins, ['p1', job, 0.03, 1001])
  await db.run(ins, ['p2', job, 0.05, 1002])
  await db.run(ins, ['p0', job, 0, 1003])   // a $0 hold (a free call) is no billed step
  await db.run("UPDATE scan_jobs SET status = 'failed', error = 'accounting_uncertain', finished_at = 2213, claimed_at = NULL WHERE id = ?", [job])
  assert.deepEqual(await readUncertainHold(db, 'A', job), { usd: 0.08, steps: 2 })
})

// Council: the reaper can stop a job as accounting_uncertain with no reserved row left (e.g. the ledger itself was unreadable).
bothEngines('#1157 no still-reserved row: the stopped scan answers definitely and names no count or amount', async ({ db }) => {
  const job = await createJob(db, 'A', { business_name: 'b', industry: 'manufacturing', location: 'Bangalore' }, '{}')
  await db.run("UPDATE scan_jobs SET status = 'running', claimed_at = 1000, attempts = 1 WHERE id = ?", [job])
  await db.run("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, reason, created_at, settled_at) VALUES ('k1', 'A', ?, 1, 'llm.anthropic', 0.02, 0.001, 'settled', NULL, 1001, 1002)", [job])
  await db.run("UPDATE scan_jobs SET status = 'failed', error = 'accounting_uncertain', finished_at = 2213, claimed_at = NULL WHERE id = ?", [job])
  const o = (await readScanStatus(db, 'A', job))?.outcome as { label: string; detail: string }
  assert.equal(o.label, 'Stopped after an interruption')
  assert.doesNotMatch(`${o.label} ${o.detail}`, HEDGE)
})

test('#1157 a ledger read that fails gives no count and no amount (never a made-up one)', async () => {
  const failing = { get: async () => { throw new Error('read failed') } } as never
  assert.equal(await readUncertainHold(failing, 'A', 'a1157b000000000000000005'), null)
})
