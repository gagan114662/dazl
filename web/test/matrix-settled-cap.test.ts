import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { runCase, runMatrixCases } from '../scripts/matrix-run.mts'
import type { CaseResult } from '../scripts/matrix-score.mts'

test('a settled benchmark overrun cannot pass or dispatch another case', async () => {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  const master = randomBytes(32)
  // The runner is injected below. This value only lets its fixture claim the job.
  saveKey(db, 'matrix-x', 'anthropic', 'local-test-placeholder', master)
  const attempted: string[] = []
  const results: CaseResult[] = []
  const thresholds = { ready_leads_min: 0, named_contact_min_pct: 0, dated_source_min_pct: 0, location_category_match_min_pct: 0, per_case_confirm_cap_usd: 0.5 }
  try {
    const cases = ['at-cap', 'over-cap', 'after'].map(id => ({ id, label: id, query: 'Synthetic benchmark case', expect: { location_keywords: [], category_keywords: [] } }))
    for await (const result of runMatrixCases(cases, c => {
      attempted.push(c.id)
      return runCase(db, c, { tenant: 'matrix-x', cap: 0.5, timeoutS: 5, thresholds, deps: { master }, run: async (_, job) => {
        db.prepare("INSERT INTO scan_spend_calls (id, user_id, scan_job_id, attempt, kind, reserve_usd, actual_usd, status, created_at) VALUES (?, 'matrix-x', ?, 1, 'llm', 0.25, ?, 'settled', ?)").run(c.id, job.id, c.id === 'over-cap' ? 0.50003 : 0.5, 1000)
        db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(job.id)
        return 'done'
      } })
    })) results.push(result)
    assert.deepEqual(attempted, ['at-cap', 'over-cap'])
    assert.deepEqual(results.map(r => [r.status, r.usd, r.pass, r.cost_over_cap, r.cost_unsettled]), [
      ['done', 0.5, true, undefined, undefined], ['done', 0.50003, false, true, undefined],
    ])
    assert.match(results[1].why.join(' '), /0\.50003.*0\.5/)
  } finally { db.close() }
})
