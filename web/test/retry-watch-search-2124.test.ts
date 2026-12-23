// Try again on a watch run or an older search saved without its offer, through the real retry and scan routes
// (test/helpers/retry-watch-search-runtime.mts): it runs again with its own request, or starts nothing and says why.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('#2124 Try again on a search saved without its offer (real POST /api/scan/retry and POST /api/scan, real scheduler)', () => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/scan-route-loader.mjs', '--test', '--test-reporter=tap', './test/helpers/retry-watch-search-runtime.mts'],
  { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 60000 })
  assert.equal(r.error, undefined)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /# pass 6\b/); assert.match(r.stdout, /# fail 0/)
})
