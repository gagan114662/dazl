import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

test('#1980 a real crawl and saved DNS result determine Home Ready without claiming mailbox acceptance', () => {
  const env: NodeJS.ProcessEnv = { ...process.env, SITECRAWL_ENABLED: '1', SITECRAWL_GAP_MS: '0' }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/scan-route-loader.mjs', '--test-reporter=tap',
    '--test', './test/helpers/home-ready-discovery-crawl-1910-runtime.mts',
  ], { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120_000 })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /# pass 4\b/)
})
