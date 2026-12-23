import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

// PR #2403 was merged with two parents. Only its first parent was the prior state of main.
const baseline = 'c33dac91e5d7011cfca9c04d73d42d54083b5b03'
const landed = 'e799bfb4bc262641346974e2e590a7deba6c5f98'
const pullHead = 'b3b299b05a0d865c795264b3b38a137e31f63cd1'
const selector = fileURLToPath(new URL('./staging-benchmark-refs.mjs', import.meta.url))
const cwd = fileURLToPath(new URL('../', import.meta.url))
const history = (...pins) => spawnSync(process.execPath, [selector, '--main-history', ...pins], { cwd, encoding: 'utf8' })

test('Post-merge benchmark preserves both historical pins after main moves', () => {
  const result = history(baseline, landed)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, `matrix={"include":[{"side":"base","commit":"${baseline}"},{"side":"candidate","commit":"${landed}"}]}\n`)
})

for (const [intent, pair, message] of [
  ['a merged branch head instead of the landed commit', [baseline, pullHead], /first-parent main history/],
  ['a merged branch head instead of the baseline', [pullHead, landed], /first-parent main history/],
  ['a baseline newer than the candidate', [landed, baseline], /first-parent main history/],
  ['the same revision on both sides', [baseline, baseline], /two distinct full commit SHAs/],
  ['an abbreviated SHA', [baseline.slice(0, 7), landed], /two distinct full commit SHAs/],
  ['an unpinned candidate', [baseline], /two distinct full commit SHAs/],
]) {
  test(`Post-merge benchmark refuses ${intent} without starting either build`, () => {
    const result = history(...pair)
    assert.equal(result.status, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, message)
  })
}
