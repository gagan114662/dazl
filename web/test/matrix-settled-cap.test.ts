import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { runCase, runMatrixCases } from '../scripts/matrix-run.mts'
import type { CaseResult } from '../scripts/matrix-score.mts'

test('#2249 a settled benchmark overrun cannot pass or dispatch another case', async () => {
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

test('#2249 the CLI reports a settled overrun and exits before the next case', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-matrix-cap-'))
  try {
    const matrix = join(dir, 'matrix.json')
    const loader = join(dir, 'fixture.mjs')
    const envFile = join(dir, 'fixture.env')
    const out = join(dir, 'output')
    const thresholds = { ready_leads_min: 0, named_contact_min_pct: 0, dated_source_min_pct: 0, location_category_match_min_pct: 0, per_case_confirm_cap_usd: 0.5 }
    const cases = ['first', 'second'].map(id => ({
      id, label: id, query: 'Synthetic benchmark case', expect: { location_keywords: [], category_keywords: [] },
    }))
    writeFileSync(matrix, JSON.stringify({ thresholds, cases }))
    writeFileSync(envFile, 'MATRIX_ANTHROPIC_KEY=fixture-only\nTINYFISH_API_KEY=fixture-only\n')
    // The USD 0.75 amount is from the billed interruption in #1910 (comment 7353939695).
    // The USD 0.50 test cap and reservation are fixtures, not claims about that production run.
    const runner = new URL('../scripts/matrix-run.mts', import.meta.url).href
    const spend = new URL('../lib/scan/spend-cap.ts', import.meta.url).href
    const fixture = `
import { runCase as actualRun } from ${JSON.stringify(runner)}
import { reserveScanSpend, runWithScanSpend, scanCapConfig } from ${JSON.stringify(spend)}
export { runMatrixCases } from ${JSON.stringify(runner)}
export function runCase(db, task, options) {
  return actualRun(db, task, { ...options, run: async (_, job) => {
    const context = {
      db, jobId: job.id, tenantId: job.user_id, attempt: job.attempts,
      cap: scanCapConfig({}), requestMaxUsd: options.cap, accountLimits: null,
    }
    const hold = await runWithScanSpend(context, () => reserveScanSpend('llm.anthropic', () => 0.25))
    await hold.settle(0.75)
    db.prepare("UPDATE scan_jobs SET status = 'failed', error = 'scan_timeout' WHERE id = ?").run(job.id)
    return 'failed'
  } })
}
`
    writeFileSync(loader, `export function resolve(specifier, context, next) {
      // Exercise the preflight with a synthetic public answer. The runner
      // below performs only local transactions and the net fence stays on.
      if (specifier === 'node:dns/promises' && context.parentURL?.endsWith('/scripts/matrix-local.mts')) {
        const dns = 'export async function lookup() { return [{ address: "93.184.216.34", family: 4 }] }'
        return { url: 'data:text/javascript,' + encodeURIComponent(dns), shortCircuit: true }
      }
      if (specifier !== './matrix-run.mts' || !context.parentURL?.endsWith('/scripts/matrix-local.mts')) return next(specifier, context)
      return { url: ${JSON.stringify('data:text/javascript,' + encodeURIComponent(fixture))}, shortCircuit: true }
    }`)
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import',
      './test/helpers/net-fence.ts', '--loader', loader, 'scripts/matrix-local.mts', '--env-file', envFile, '--matrix', matrix, '--out', out, '--json'], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin' },
      encoding: 'utf8', timeout: 30000,
    })
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /Benchmark stopped after 1\/2 cases: settled spend exceeded the case cap\./)
    const report = readdirSync(out).find(name => name.endsWith('.json'))
    assert.ok(report)
    const data = JSON.parse(readFileSync(join(out, report), 'utf8'))
    assert.equal(data.stopped, 'cost_over_cap')
    assert.deepEqual(data.results.map((r: CaseResult) => [r.id, r.usd, r.pass, r.cost_over_cap]), [['first', 0.75, false, true]])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
