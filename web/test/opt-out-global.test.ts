// An unsubscribe blocks every dazl customer from emailing that address (Quest's decision, 2026-12-14). Bounces and a
// workspace's own do-not-contact entries stay with that workspace. lib/outreach/opt-out-scope.ts holds the rule.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import Database from 'better-sqlite3'
import { migrateOutreach } from '../lib/outreach/store.ts'
import { isSuppressed, suppress } from '../lib/outreach/service.ts'
import { plainSequenceStopReason } from '../lib/outreach/sequences.ts'

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8')
const fresh = () => { const db = new Database(':memory:'); migrateOutreach(db); return db }

test('an unsubscribe from one customer blocks every other customer', () => {
  const db = fresh()
  suppress(db, 'tA', 'Bo@North.test', 'unsubscribe')
  for (const t of ['tA', 'tB', 'tC']) assert.equal(isSuppressed(db, t, 'bo@north.test'), true, t)
})

test('a bounce or a manual do-not-contact entry stays with the workspace that made it', () => {
  const db = fresh()
  suppress(db, 'tA', 'cy@north.test', 'bounce'); suppress(db, 'tA', 'di@north.test', 'manual')
  assert.equal(isSuppressed(db, 'tA', 'cy@north.test'), true); assert.equal(isSuppressed(db, 'tA', 'di@north.test'), true)
  assert.equal(isSuppressed(db, 'tB', 'cy@north.test'), false); assert.equal(isSuppressed(db, 'tB', 'di@north.test'), false)
})

test("a stopped sequence's label: another customer's unsubscribe reads Unsubscribed, the workspace's own row wins", () => {
  const db = fresh()
  suppress(db, 'tA', 'bo@north.test', 'unsubscribe')
  assert.equal(plainSequenceStopReason(db, 'tB', 'bo@north.test', 'stopped', 'suppressed'), 'Unsubscribed')
  suppress(db, 'tB', 'bo@north.test', 'bounce')
  assert.equal(plainSequenceStopReason(db, 'tB', 'bo@north.test', 'stopped', 'suppressed'), 'Email bounced')
})

test('the cross-customer lookup uses the email index, not a full scan', () => {
  const db = fresh()
  const plan = (db.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM suppressions WHERE email = ? AND (tenant_id = ? OR reason = 'unsubscribe')").all('a@b.test', 't') as { detail: string }[]).map(r => r.detail).join(' ')
  assert.match(plan, /suppressions_email|sqlite_autoindex_suppressions/)
  assert.doesNotMatch(plan, /^SCAN suppressions$/)
})

test('every send gate checks opt-outs through the shared scope, never a per-workspace match', () => {
  const gates = ['lib/outreach/send-authority.ts', 'lib/outreach/service.ts', 'lib/outreach/followups.ts', 'lib/outreach/reopen.ts', 'lib/outreach/sequences.ts', 'lib/people/email-pattern.ts']
  for (const f of gates) {
    const src = read(f)
    assert.doesNotMatch(src, /FROM suppressions WHERE tenant_id = \? AND (lower\()?email/, `${f} still matches opt-outs per workspace`)
    assert.match(src, /opt-out-scope\.ts/, `${f} uses the shared scope`)
  }
  assert.match(read('lib/db/migrations/pg/0089_suppressions_email.sql'), /CREATE INDEX IF NOT EXISTS suppressions_email ON suppressions \(email\)/)
})

for (const reason of ['manual', 'bounce'] as const) test(`#2258 an unsubscribe after a local ${reason} still blocks other workspaces`, () => {
  const db = fresh()
  try {
    suppress(db, 'tA', 'Bo@North.test', reason)
    assert.equal(isSuppressed(db, 'tB', 'bo@north.test'), false)
    suppress(db, 'tA', 'bo@north.test', 'unsubscribe')
    suppress(db, 'tA', 'bo@north.test', reason)
    assert.equal(isSuppressed(db, 'tB', 'bo@north.test'), true)
    assert.equal(plainSequenceStopReason(db, 'tB', 'bo@north.test', 'stopped', 'suppressed'), 'Unsubscribed')
    assert.equal(isSuppressed(db, 'tB', 'other@north.test'), false)
  } finally { db.close() }
})
