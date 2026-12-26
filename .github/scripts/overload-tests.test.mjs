import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { BUDGET_MS, overload, RUNS, select } from './overload-tests.mjs'

test('it takes changed test files only, and leaves the backup tests to their own job', () => {
  assert.deepEqual(select(['web/test/a.test.ts', 'web/test/helpers/b.ts', 'web/lib/c.ts', 'web/test/slow.test.ts', 'web/test/d.test.mjs', 'web/test/ui/e.ui.mjs'], ['test/slow.test.ts']),
    ['test/a.test.ts', 'test/d.test.mjs'])
})

test('one failure in the runs is a failure; a steady test is not', () => {
  const runs = {}, lines = []
  const failed = overload(['test/steady.test.ts', 'test/flaky.test.ts'], f => { runs[f] = (runs[f] ?? 0) + 1; return f.includes('steady') || runs[f] < RUNS }, { log: l => lines.push(l) })
  assert.deepEqual(failed, ['test/flaky.test.ts'])
  assert.deepEqual(runs, { 'test/steady.test.ts': RUNS, 'test/flaky.test.ts': RUNS })
  assert.match(lines.join(), /flaky\.test\.ts fails on a busy machine/)
})

test('running out of time is said, never silent', () => {
  let t = 0; const lines = []
  overload(['test/a.test.ts', 'test/b.test.ts'], () => { t += BUDGET_MS; return true }, { now: () => t, log: l => lines.push(l) })
  assert.match(lines.join(), /not run on a busy machine: test\/b\.test\.ts/)
})

test('a pull request that is ready for review runs it', () => {
  const step = readFileSync(new URL('../workflows/web-ci.yml', import.meta.url), 'utf8').match(/- name: Changed tests also pass on a busy machine\n[\s\S]*?(?=\n      - name)/)[0]
  assert.match(step, /draft == false/); assert.match(step, /overload-tests\.mjs "\$PR_BASE_SHA" "\$GITHUB_SHA"/)
})
