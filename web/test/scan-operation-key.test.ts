import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// GetFoolish/dazl-qa#43: POST /api/scan accepts an Idempotency-Key (real handler, stubbed, offline). A repeat returns the
// first job and reserves nothing; a race yields one search; keys are per workspace, expire after a day and are validated.
test('POST /api/scan with an operation key: repeat, race, conflict, workspace scope, expiry, malformed, and no key unchanged', () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/scan-route-loader.mjs',
    '--test', './test/helpers/scan-operation-key-runtime.mts',
  ], { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  // '#' is the TAP reporter's summary (CI's Node); 'ℹ' is the spec reporter's, the default on newer Node
  assert.match(result.stdout, /^(#|ℹ) pass 12$/m); assert.match(result.stdout, /^(#|ℹ) fail 0$/m)
})
