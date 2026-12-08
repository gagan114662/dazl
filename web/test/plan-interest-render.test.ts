// GetFoolish/dazl-qa#2 (owner decision 2026-12-08): the "Tell me when plans open" box, rendered. node --test cannot
// strip .tsx, so the tests run in a child process with the repo's tsx loader plus the app's @/ paths. The states and
// what each must show are in test/helpers/plan-interest-render-runtime.mts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('the plan-interest box renders for a final refusal without billing, confirmed after a press, and not otherwise', () => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/app-tsx-loader.mjs', '--test-reporter=tap', '--test', './test/helpers/plan-interest-render-runtime.mts'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.error, undefined)
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /# pass 8\b/, r.stdout)
  assert.match(r.stdout, /# fail 0\b/, r.stdout)
})
