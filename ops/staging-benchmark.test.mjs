import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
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

function stagingTree(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-stage-links-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const web = join(dir, 'web'), aliases = join(web, '.next/node_modules'), dependency = join(web, 'node_modules/better-sqlite3')
  mkdirSync(aliases, { recursive: true })
  mkdirSync(dependency, { recursive: true })
  const lock = JSON.parse(readFileSync(new URL('../web/package-lock.json', import.meta.url), 'utf8'))
  writeFileSync(join(dependency, 'package.json'), JSON.stringify(lock.packages['node_modules/better-sqlite3']))
  const run = (mode, root = web) => spawnSync(process.execPath, [join(ops, 'staging-benchmark-links.mjs'), mode, root], { encoding: 'utf8' })
  return { dir, web, aliases, dependency, run }
}

test('Staging packaging preserves Next runtime links without packing the installed dependency', t => {
  const { dir, web, aliases, run } = stagingTree(t)
  const external = join(aliases, 'better-sqlite3-90e2652d1716b047'), internal = join(aliases, 'build-id')
  const buildId = join(web, '.next/BUILD_ID')
  writeFileSync(buildId, main)
  symlinkSync('../../node_modules/better-sqlite3', external)
  symlinkSync(buildId, internal)
  const packed = run('pack')
  assert.equal(packed.status, 0, packed.stderr)
  assert.equal(existsSync(external), false)
  assert.equal(existsSync(internal), false)
  const relocated = join(dir, 'assembled')
  renameSync(web, relocated)
  const restored = run('restore', relocated)
  assert.equal(restored.status, 0, restored.stderr)
  assert.equal(realpathSync(join(relocated, '.next/node_modules/better-sqlite3-90e2652d1716b047')), realpathSync(join(relocated, 'node_modules/better-sqlite3')))
  assert.equal(readFileSync(join(relocated, '.next/node_modules/build-id'), 'utf8'), main)
})

test('Staging packaging refuses a runtime link that resolves outside the build and dependencies', t => {
  const { dir, web, aliases, run } = stagingTree(t)
  const alias = join(aliases, 'better-sqlite3-90e2652d1716b047')
  symlinkSync('../../node_modules/outside', alias)
  symlinkSync(dir, join(web, 'node_modules/outside'))
  const result = run('pack')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /resolves outside/)
  assert.equal(existsSync(join(web, '.next/staging-runtime-links.json')), false)
})


test('Matched staging runner uses the Claude subscription route only', () => {
  const runner = readFileSync(new URL('../web/scripts/staging-benchmark.mts', import.meta.url), 'utf8')
  assert.match(runner, /from '\.\/claude-local\.mts'/)
  assert.match(runner, /claudeTurn\(undefined, version\)/)
  assert.match(runner, /subscriptionLogin\(\)/)
  assert.match(runner, /provider: 'claude'/)
  assert.match(runner, /mode: 'claude-cli'/)
  assert.doesNotMatch(runner, /cliTurn|codexCommand|signedIn|provider: 'openai'|mode: 'chatgpt-codex-cli'|process\.platform/)
  // The runner installs dependencies, so it must refuse at least every box path the deploy script refuses, and the
  // environment may only add paths.
  const deploy = readFileSync(new URL('./staging/deploy.sh', import.meta.url), 'utf8')
  const boxPaths = deploy.match(/^BOX_MARKERS=\$\{DAZL_BOX_MARKERS:-([^}]+)\}$/m)?.[1].split(/\s+/) ?? []
  assert.ok(boxPaths.length >= 4)
  const listed = runner.match(/^const boxMarkers = \[([^\]]+)\]$/m)?.[1] ?? ''
  for (const path of boxPaths) assert.ok(listed.includes(`'${path}'`), path)
  assert.match(runner, /\[\.\.\.boxMarkers, \.\.\.\(process\.env\.DAZL_BOX_MARKERS \?\? ''\)/)
  const docs = readFileSync(new URL('../bench/README.md', import.meta.url), 'utf8')
  const matched = docs.split('## Matched staging runs')[1]?.split('## Personal ChatGPT QA')[0] ?? ''
  assert.match(matched, /owner’s Claude subscription/)
  assert.doesNotMatch(matched, /ChatGPT|Codex CLI signed in|Anthropic API/)
})
