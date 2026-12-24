import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// #2591 row 6: the LinkedIn draft for a lead whose named buyer's profile the search found, off by default (helpers/linkedin-draft-route-2591-runtime.mts).
test('#2591 LinkedIn draft-only: off by default; when on, a note and a message for the workspace\'s own LinkedIn-ready lead, nothing written or sent', () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  delete env.DAZL_LINKEDIN_DRAFTS
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs',
    '--test', '--test-reporter=tap', './test/helpers/linkedin-draft-route-2591-runtime.mts',
  ], { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /# pass 3\b/)
})
