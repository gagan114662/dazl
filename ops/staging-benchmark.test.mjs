import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const ops = import.meta.dirname
const main = '845177ae87a72b538bb8d6695fa5229b91b6c5b9'
const head = 'e63a2d525e3a66c1de39793dac1fcf0ba4f63569'
const pr = { number: 2425, state: 'open', base: { ref: 'main', sha: '17d7338e617c709138110e60fcc05c5b9b3b0ca4' }, head: { sha: head } }

function plan(t, input, ...args) {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-stage-plan-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'pull.json')
  writeFileSync(file, JSON.stringify(input))
  return spawnSync(process.execPath, [join(ops, 'staging-benchmark-refs.mjs'), file, ...args], { encoding: 'utf8' })
}

test('Matched staging request: select current main and the exact PR head, not the PR’s historical base', t => {
  const result = plan(t, pr, main, main, head)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.slice('matrix='.length)), { include: [{ side: 'base', commit: main }, { side: 'candidate', commit: head }] })
})

test('Matched staging request: reject a stale pair before emitting a build matrix', t => {
  const result = plan(t, pr, main, pr.base.sha, head)
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /refresh the plan/)
})

test('Matched staging request: event-based build uses full head and current main, not a merge SHA', t => {
  const result = plan(t, { pull_request: pr }, main)
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout.slice('matrix='.length)), { include: [{ side: 'base', commit: main }, { side: 'candidate', commit: head }] })
})

test('Matched staging request: build refuses a checkout at the other commit before installing anything', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-stage-refusal-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(ops, '..')
  const own = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim()
  const other = own === head ? main : head
  const result = spawnSync('bash', [join(ops, 'staging-benchmark-build.sh'), repo, other, join(dir, 'output')], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /checkout or output does not match the plan/)
  assert.equal(result.stdout, '')
})
