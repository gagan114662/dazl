// GetFoolish/dazl-qa#2 (owner decision 2026-12-08): runs test/helpers/plan-interest-route-runtime.mts in its own
// process (it loads the route handlers through the test route loader): POST /api/plan-interest, the state GET
// /api/usage carries and the operator's read, on SQLite and, with DAZL_TEST_PG_URL, on Postgres.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('plan interest routes: signed-out 401, idempotent press, own state only, both engines', () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT // the child reports as its own run, so its TAP output is readable here
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', '--test-reporter=tap', '--test', './test/helpers/plan-interest-route-runtime.mts'],
  { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.error, undefined, String(r.error))
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /# fail 0\b/, r.stdout)
  assert.match(r.stdout, process.env.DAZL_TEST_PG_URL ? /# pass 2\b/ : /# pass 1\b/, r.stdout)
  if (process.env.DAZL_TEST_PG_URL) assert.match(r.stdout, /PLAN INTEREST ROUTES IDENTICAL/)
})
