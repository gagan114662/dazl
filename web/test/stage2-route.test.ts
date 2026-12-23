import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'

test('the stage-2 route: off by default, scoped to the account, honest when the worker is down', () => {
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/tenant-route-register.mjs', '--test', './test/helpers/stage2-route-runtime.mts'], { encoding: 'utf8' })
  assert.equal(run.status, 0, run.stdout + run.stderr)
})
