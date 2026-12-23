import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function checkBoundary(mode: 'outcome' | 'wordings' | 'control' | 'wordings-control') {
  const env: NodeJS.ProcessEnv = { ...process.env, DAZL_SIGNAL_BOUNDARY: mode }
  delete env.NODE_TEST_CONTEXT
  return spawnSync(process.execPath, [
    '--experimental-strip-types', '--loader', './test/helpers/signal-boundary-loader-2084.mjs',
    './test/helpers/signal-boundary-runtime-2084.mjs',
  ], { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 30000 })
}

test('#2084: the outcome and wording reader work without the targeting compiler', () => {
  const denied = checkBoundary('control')
  assert.notEqual(denied.status, 0)
  assert.match(denied.stderr, /signal boundary: targeting dependency refused/)
  const deniedWording = checkBoundary('wordings-control')
  assert.notEqual(deniedWording.status, 0)
  assert.match(deniedWording.stderr, /signal boundary: wording dependency refused/)
  for (const mode of ['outcome', 'wordings'] as const) {
    const result = checkBoundary(mode)
    assert.equal(result.error, undefined)
    assert.equal(result.status, 0, result.stdout + result.stderr)
  }
})
