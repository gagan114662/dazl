// The real /api/health, /api/health/ready and /api/health/live handlers (test/helpers/health-route-runtime.mts). Each
// store mode runs in its own process: getDb() picks the store once per process.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { pgSkip } from './helpers/pg-test.ts'

const TITLES: Record<string, string> = {
  'sqlite': 'SQLite store answers: 200 ready',
  'pg-down': 'Postgres unreachable: /api/health and readiness 503, liveness (/api/health/live) still 200',
  'pg': 'Postgres reachable with every shipped migration: store and schema ready (503 only while raw-SQLite modules remain)',
  'pg-behind': 'Postgres missing a shipped migration: 503 not ready (schema behind)',
  'env-missing': 'a required environment variable missing: 503 not ready by count only; /api/health (databases) and liveness 200',
  'stats-hang': 'the queue answers but its alert statistics hang: 200 ready, alerts null with reason timeout (#430)',
  'mail-port-25': 'account mail set to port 25: reported (checks.mail port_25, launch.ok false) and still 200 while not required (#1089)',
  'mail-port-25-required': 'the same with DAZL_READY_REQUIRES_LAUNCH=1: 503 not ready (#1089)',
  'ledger-missing': 'no deletion ledger, required: 503 not ready, checks.deletion says not_configured (#1089)',
}

for (const mode of ['sqlite', 'pg-down', 'pg', 'pg-behind', 'env-missing', 'stats-hang', 'mail-port-25', 'mail-port-25-required', 'ledger-missing']) {
  test(`health routes: ${TITLES[mode]}`, { skip: mode === 'pg' || mode === 'pg-behind' ? pgSkip : false }, () => {
    const env: NodeJS.ProcessEnv = { ...process.env, HEALTH_MODE: mode }
    delete env.NODE_TEST_CONTEXT
    // the net-fence preload scrubs DATABASE_URL, so the runtime sets it from this
    if (mode === 'pg-down') env.HEALTH_DATABASE_URL = 'postgres://dazl@127.0.0.1:1/none'
    const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
      '--loader', './test/helpers/health-route-loader.mjs', '--test', '--test-reporter=tap', './test/helpers/health-route-runtime.mts'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
    assert.equal(r.error, undefined)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /# pass 1\b/)
    assert.match(r.stdout, new RegExp(`HEALTH_ROUTES ${mode}\\b`))
  })
}
