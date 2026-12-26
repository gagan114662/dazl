// Auto-merge survives a push on GitHub, so a commit nobody reviewed could merge by itself. This keeps the job that turns it off.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

test('every push to an armed pull request turns auto-merge off, whatever files it changes', () => {
  const wf = read('.github/workflows/disarm-auto-merge.yml')
  assert.match(wf, /^on:\n  pull_request:\n    types: \[synchronize\]\npermissions:/m, 'no branch or path filter')
  assert.match(wf, /^    if: github\.event\.pull_request\.auto_merge != null$/m)
  assert.match(wf, /^          gh pr merge "\$PR" --disable-auto$/m)
  assert.doesNotMatch(wf, /uses:|\|\| true|continue-on-error/, 'it runs no code of the pull request and a failure is red')
})

test('the rules turn auto-merge on only for the approved head', () => {
  assert.match(read('AGENTS.md'), /gh pr merge <number> --auto --merge --match-head-commit <approved SHA>/)
})
