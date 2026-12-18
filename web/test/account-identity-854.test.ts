import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('#854 Home, benchmark and repeat scans use the same company identities', () => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/scan-route-loader.mjs', '--test-reporter=tap', '--test', './test/helpers/account-identity-854.mts'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /# pass 3/)
})

test('#854 only usable independent websites can disambiguate an account', async () => {
  const { accountHost } = await import('../lib/scan/company-identity.ts')
  assert.equal(accountHost(' https://WWW.Example.test./team '), 'example.test')
  for (const invalid of ['', 'localhost', '127.0.0.1', 'https://person@east.example', 'jobs.lever.co', 'www.linkedin.com', 'boards.greenhouse.io', 'weworkremotely.com']) {
    assert.equal(accountHost(invalid), null, invalid)
  }
})
