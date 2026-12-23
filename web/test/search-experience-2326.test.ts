import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateScan } from '../lib/scan/store.ts'
import { addEnrichment, migrateConnectors } from '../lib/connectors/store.ts'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
import { routedDomain } from './helpers/mailbox-evidence.ts'
import { isSearchView, recordSearchView } from '../lib/analytics/search-view.ts'
import { searchExperience, searchHealth } from '../lib/ops/search-experience.ts'
import { schedulerHealthResponse } from '../lib/ops/scheduler-runs.ts'

const now = Math.floor(Date.now() / 1000)
const at = now - 1000
const tenant = 'private-workspace'
const job = (n: number) => n.toString(16).padStart(24, '0')
const receipt = (id: string, phase: string) => ({ event: 'search_view', job_id: id, phase })
function fixture() {
  const raw = new Database(':memory:')
  migrateScan(raw)
  migrateConnectors(raw)
  migrateOutreach(raw)
  const db = sqliteDb(raw)
  const accept = (n: number, accepted: number | null = at) => {
    const id = job(n)
    raw.prepare(`INSERT INTO scan_jobs (id, user_id, business_name, industry, location, created_at, search_accepted_at)
      VALUES (?, ?, 'private-query', 'private-industry', 'private-city', ?, ?)`).run(id, tenant, accepted ?? at, accepted)
    return id
  }
  const claim = (id: string, delay: number) =>
    raw.prepare("UPDATE scan_jobs SET status = 'running', claimed_at = ?, attempts = attempts + 1 WHERE id = ?").run(at + delay, id)
  const save = (id: string, delay: number, lead = id) => {
    const day = new Date((at - 86400) * 1000).toISOString().slice(0, 10)
    raw.prepare(`INSERT INTO leads(id, scan_job_id, company, source_kind, signal, source_url, event_date, created_at, fit, intent)
      VALUES (?, ?, 'private-buyer', 'discover', 'private-signal asking for a service', 'https://private.example', ?, ?, 4, 3)`).run(lead, id, day, at + delay)
  }
  const finish = (id: string, error: string | null = null, status = 'done') =>
    raw.prepare('UPDATE scan_jobs SET status = ?, error = ?, claimed_at = NULL, finished_at = ? WHERE id = ?').run(status, error, at + 400, id)
  const settle = (id: string) => raw.prepare(`INSERT INTO scan_spend_calls
    (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, created_at, settled_at)
    VALUES (?, ?, ?, 1, 'llm.test', 0, 0, 'settled', ?, ?)`).run(id, tenant, id, at + 42, at + 172)
  return { raw, db, accept, claim, save, finish, settle }
}

test('one acceptance across retries, delayed queue and provider, different save, render and confirmed Ready times', async () => {
  const { raw, db, accept, claim, save, finish, settle } = fixture()
  const id = accept(1)
  accept(2, null) // predates instrumentation
  accept(3, now - 86401)
  claim(id, 30)
  settle(id)
  raw.prepare("UPDATE scan_jobs SET status = 'pending', claimed_at = NULL WHERE id = ?").run(id)
  claim(id, 180)
  save(id, 200)
  save(id, 203, 'second')
  await recordSearchView(db, tenant, receipt(id, 'shown'), at + 220)
  await recordSearchView(db, tenant, receipt(id, 'shown'), at + 225)
  await recordSearchView(db, tenant, receipt(id, 'ready'), at + 230)
  assert.equal((await searchExperience(db, now)).milestones.first_ready.n, 0, 'browser cannot declare readiness')
  const host = 'private.example', source = `https://${host}/team/dana-reyes`, checked = at + 290
  raw.prepare('UPDATE leads SET company_domain = ? WHERE id = ?').run(host, id)
  const publication = { connector: 'discover', source_url: source, source_date: new Date(checked * 1000).toISOString().slice(0, 10), retrieved_at: checked, confidence: null }
  addEnrichment(raw, tenant, id, { ...publication, kind: 'person', value: 'Dana Reyes, Head of Sales', label: null })
  addEnrichment(raw, tenant, id, { ...publication, kind: 'email', value: `dana.reyes@${host}`, label: PAGE_PROVEN_EMAIL_LABEL })
  addEnrichment(raw, tenant, id, routedDomain(host, checked))
  await recordSearchView(db, tenant, receipt(id, 'ready'), at + 301)
  await recordSearchView(db, tenant, receipt(id, 'ready'), at + 310)
  finish(id)
  migrateScan(raw) // an upgrade/restart must not move the timestamps
  const report = await searchExperience(db, now)
  assert.equal(report.accepted, 1)
  assert.equal(report.retried, 1)
  const m = report.milestones
  assert.deepEqual([m.first_claim, m.first_reservation, m.first_settlement, m.first_saved, m.first_shown, m.first_ready, m.terminal].map(x => x.p95_s),
    [30, 42, 172, 200, 220, 301, 400])
  assert.doesNotMatch(JSON.stringify(report), /private|00000000000000000000000/)
  raw.close()
})

test('strict event shape, server clock, owner, missing view, no saved rows, abandoned tab, explicit stop and timeouts', async () => {
  const { raw, db, accept, claim, save, finish, settle } = fixture()
  const empty = accept(1)
  assert.equal(isSearchView({ ...receipt(empty, 'view'), timestamp: now }), false)
  assert.equal(isSearchView(receipt('private-buyer', 'shown')), false)
  assert.equal(isSearchView(receipt(empty, 'private-signal')), false)
  await recordSearchView(db, 'other', receipt(empty, 'view'), at + 1)
  await recordSearchView(db, tenant, receipt(empty, 'view'), at - 1)
  await recordSearchView(db, tenant, receipt(empty, 'view'), at + 86401)
  claim(empty, 1)
  settle(empty)
  await recordSearchView(db, tenant, receipt(empty, 'shown'), at + 200)
  finish(empty)
  const stopped = accept(2)
  claim(stopped, 10)
  await recordSearchView(db, tenant, receipt(stopped, 'view'), at + 2)
  await recordSearchView(db, tenant, receipt(stopped, 'left'), at + 15)
  finish(stopped, 'cancelled', 'failed')
  const partial = accept(3)
  claim(partial, 3)
  save(partial, 10)
  await recordSearchView(db, tenant, receipt(partial, 'shown'), at + 20)
  finish(partial, 'stopped_early')
  const timed = accept(4)
  claim(timed, 2)
  finish(timed, 'scan_timeout', 'failed')
  const deadline = accept(5)
  claim(deadline, 10)
  save(deadline, 42)
  raw.prepare('INSERT INTO scan_run_report (job_id, attempt, report) VALUES (?, 1, ?)').run(deadline,
    JSON.stringify({ discover: { cut_short: ['engine_deadline'], note: 'private-prompt' } }))
  finish(deadline)
  const a = await searchExperience(db, now)
  assert.deepEqual([a.accepted, a.empty, a.empty_after_settlement, a.stopped, a.timed_out, a.partial, a.left_before_shown, a.missing_view, a.saved_unshown], [5, 1, 1, 2, 2, 2, 1, 3, 1])
  assert.deepEqual(a.milestones.first_shown, { n: 1, missing: 4, p50_s: 20, p95_s: 20, p99_s: 20, within: 1, target_s: 120, fraction_of_accepted: .2 })
  assert.equal(a.milestones.first_ready.p99_s, null)
  assert.doesNotMatch(JSON.stringify(a), /private/)
  raw.close()
})

test('nearest-rank tail, unanswered jobs in denominator, low volume guard, fresh jobs get a full window, recovery', async () => {
  const { raw, db, accept } = fixture()
  assert.equal((await searchExperience(db, now)).milestones.first_shown.fraction_of_accepted, null)
  for (let i = 1; i <= 19; i++) accept(i)
  accept(999, now - 299)
  assert.equal((await searchHealth(db, now)).state, 'low_volume')
  for (let i = 20; i <= 100; i++) accept(i)
  assert.equal((await searchHealth(db, now)).state, 'missing_views')
  raw.prepare('UPDATE scan_jobs SET search_viewed_at = ? WHERE search_accepted_at = ?').run(at + 1, at)
  const accountStore = new Database(':memory:')
  const response = await schedulerHealthResponse(accountStore, now, () => raw)
  accountStore.close()
  assert.equal(response.status, 200)
  assert.equal((await response.json()).search_health, 'slow_or_empty')
  for (let i = 1; i <= 100; i++) raw.prepare('UPDATE scan_jobs SET search_shown_at = ? WHERE id = ?').run(at + i, job(i))
  assert.equal((await searchHealth(db, now)).state, 'low_ready')
  raw.prepare('UPDATE scan_jobs SET search_ready_at = ? WHERE id <= ?').run(at + 300, job(10))
  const a = await searchExperience(db, now)
  assert.deepEqual([a.alert.state, a.alert.eligible, a.accepted, a.milestones.first_shown.p95_s, a.milestones.first_shown.p99_s], ['ok', 100, 101, 95, 99])
  raw.close()
})

test('an aborted save cannot mark a milestone and replacing a streamed row cannot reset the first committed save', async () => {
  const { raw, db, accept, claim, save } = fixture()
  const id = accept(1)
  claim(id, 8)
  assert.throws(raw.transaction(() => {
    save(id, 22)
    throw new Error('abort write')
  }), /abort write/)
  assert.equal((await searchExperience(db, now)).milestones.first_saved.n, 0)
  save(id, 70)
  raw.prepare('DELETE FROM leads WHERE scan_job_id = ?').run(id)
  save(id, 152, 'replacement')
  const report = await searchExperience(db, now)
  assert.equal(report.milestones.first_saved.p95_s, 70)
  assert.equal(report.milestones.first_shown.n, 0)
  assert.equal(report.milestones.first_ready.n, 0)
  assert.equal(report.active, 1)
  assert.equal(report.empty, 0)
  raw.close()
})
