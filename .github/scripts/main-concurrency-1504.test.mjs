// Refs #1504 and #1895: main pushes share a group per workflow. Web CI and release-gate let active
// runs finish; release-preflight still cancels stale runs. Web CI type-checks the whole of web/ (npm run
// check:unused = tsc --noEmit over all of web/ plus unused symbols), not only the changed files.
// Run: node --test '.github/scripts/*.test.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const wf = name => readFileSync(fileURLToPath(new URL(`../workflows/${name}.yml`, import.meta.url)), 'utf8')
const concurrency = text => {
  const m = text.match(/^concurrency:\n(?: {2}#.*\n)* {2}group: *(.+)\n {2}cancel-in-progress: *(.+)$/m)
  assert.ok(m, 'top-level concurrency block with group and cancel-in-progress')
  return { group: m[1].trim(), cancel: m[2].trim() }
}
// Evaluate the small GitHub expression subset these blocks use, for a given event context.
const evalExpr = (expr, ctx) => {
  const inner = expr.match(/^\$\{\{\s*([\s\S]+?)\s*\}\}$/)
  if (!inner) return expr
  const js = inner[1]
    .replace(/github\.event\.pull_request\.number/g, 'ctx.pr')
    .replace(/github\.event\.action/g, 'ctx.action')
    .replace(/github\.event_name/g, 'ctx.event').replace(/github\.run_id/g, 'ctx.runId').replace(/github\.sha/g, 'ctx.sha')
    .replace(/github\.ref/g, 'ctx.ref')
    .replace(/format\('([^']*)',\s*([^)]+)\)/g, (_m, f, a) => `(${JSON.stringify(f)}).replace('{0}', String(${a}))`)
  return String(Function('ctx', `return (${js})`)(ctx))
}
const groupFor = (text, ctx) => {
  const { group } = concurrency(text)
  return group.replace(/\$\{\{[\s\S]+?\}\}/g, e => evalExpr(e, ctx))
}
const push = { event: 'push', pr: undefined, runId: 111, sha: 'aaa', ref: 'refs/heads/main' }
const push2 = { ...push, runId: 222, sha: 'bbb' }
const pr = { event: 'pull_request', action: 'synchronize', pr: 1504, runId: 333, sha: 'ccc', ref: 'refs/pull/1504/merge' }
const dispatch = { event: 'workflow_dispatch', pr: undefined, runId: 444, sha: 'ddd', ref: 'refs/heads/main' }

for (const [name, mainGroup] of [['web-ci', 'web-ci-main'], ['release-gate', 'release-gate-main'], ['release-preflight', 'release-preflight-main']]) {
  test(`${name}: main pushes share ${mainGroup} and follow the workflow’s cancellation policy`, () => {
    const text = wf(name)
    assert.equal(groupFor(text, push), mainGroup)
    assert.equal(groupFor(text, push2), mainGroup, 'a second main push lands in the same group')
    assert.equal(evalExpr(concurrency(text).cancel, push), String(name === 'release-preflight'))
  })
  test(`${name}: pull requests keep their own per-PR group and still cancel; a manual run is never cancelled`, () => {
    const text = wf(name)
    assert.equal(groupFor(text, pr), `${name}-1504`)
    assert.equal(evalExpr(concurrency(text).cancel, pr), 'true')
    // #1906: a label change is the same commit; cancelling web-ci there would leave its required checks red without a failure
    if (name === 'web-ci') for (const action of ['labeled', 'unlabeled', 'reopened']) {
      assert.equal(evalExpr(concurrency(text).cancel, { ...pr, action }), 'false', `${action} must not cancel the run on the same commit`)
    }
    if (/workflow_dispatch:/.test(text)) {
      assert.notEqual(groupFor(text, dispatch), mainGroup, 'a workflow_dispatch run is not in the main push group')
      assert.equal(evalExpr(concurrency(text).cancel, dispatch), 'false')
    }
  })
}

test('web-ci fast PR checks lint affected files and run the full-repo typecheck', () => {
  const job = wf('web-ci').split('  fast-pr:\n')[1]?.split('  sqlite-shard:\n')[0]
  assert.ok(job)
  assert.match(job, /if: github\.event_name == 'pull_request'/)
  assert.match(job, /npm run check:unused/)
  assert.match(job, /npx eslint/)
})
