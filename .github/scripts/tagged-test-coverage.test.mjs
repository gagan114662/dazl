import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { audit } from './ci-coverage-audit.mjs'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const { load } = createRequire(new URL('../../web/package.json', import.meta.url))('js-yaml')
const workflowPath = '.github/workflows/acceptance-gate.yml'
const workflow = load(readFileSync(join(repo, workflowPath), 'utf8'))
const tagged = 'web/test/replayed-check.test.mjs'

// Drive the workflow against a replay of a completed build check, independently of other workflow tests.
function checkout(t, { removeTag = false, failCheck = false, shared = false } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'tagged-coverage-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const cwd = join(scratch, 'checkout')
  const eventPath = join(scratch, 'event.json')
  const metadataPath = join(scratch, 'metadata.json')
  const outputPath = join(scratch, 'output')
  mkdirSync(cwd)
  const env = { ...process.env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: 'example/project', GITHUB_OUTPUT: outputPath, GITHUB_RUN_ID: '51107324276', GITHUB_RUN_ATTEMPT: '1',
    COVERAGE_METADATA: metadataPath, PATH: `${scratch}:${process.env.PATH}`, NODE_PATH: join(repo, 'web/node_modules') }
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'NODE_TEST_CONTEXT']) delete env[key]
  const git = (...args) => execFileSync('git', ['-c', 'user.name=CI fixture', '-c', 'user.email=ci@invalid.test',
    '-c', 'commit.gpgsign=false', ...args], { cwd, env, encoding: 'utf8' }).trim()
  writeFileSync(join(scratch, 'gh'), `#!/usr/bin/env node
const input = JSON.parse(require('node:fs').readFileSync(process.env.COVERAGE_METADATA, 'utf8'))
const key = process.argv[3]?.replace('repos/example/project/', '')
if (process.argv[2] !== 'api' || !Object.hasOwn(input, key)) process.exit(1)
console.log(JSON.stringify(input[key]))
`, { mode: 0o700 })
  git('init', '-q', '-b', 'main')
  for (const path of ['.github/scripts/tagged-test-coverage.mjs', '.github/scripts/live-check-gate.mjs', 'web/scripts/gate-check.mjs', 'web/scripts/gate-check-reporter.mjs',
    'web/test/helpers/net-fence.ts']) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    copyFileSync(join(repo, path), join(cwd, path))
  }
  const checkFile = join(cwd, 'web/test/build-check.json')
  writeFileSync(checkFile, JSON.stringify({ name: 'build', conclusion: 'success' }))
  writeFileSync(join(cwd, tagged), `import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, readFileSync } from 'node:fs'
test('${shared ? '#1895 #2353' : '#1895'} completed build check passed', () => {
  const check = JSON.parse(readFileSync(new URL('./build-check.json', import.meta.url)))
  assert.equal(check.conclusion, 'success')
  appendFileSync(new URL('./test-runs.log', import.meta.url), check.name + '\\n')
})\n`)
  git('add', '.'); git('commit', '-qm', 'base')
  const previousBase = git('rev-parse', 'HEAD')
  git('switch', '-qc', 'change')
  if (removeTag) rmSync(join(cwd, tagged))
  if (failCheck) writeFileSync(checkFile, JSON.stringify({ name: 'build', conclusion: 'failure' }))
  git('add', '.'); git('commit', '--allow-empty', '-qm', 'change')
  const head = git('rev-parse', 'HEAD')
  git('switch', '-q', 'main'); git('commit', '--allow-empty', '-qm', 'base update')
  const base = git('rev-parse', 'HEAD')
  git('merge', '--no-ff', '-q', '--no-edit', 'change')
  env.GITHUB_SHA = git('rev-parse', 'HEAD')

  function metadata(body, { from, currentBody = body, lagging = false, currentTarget = 'main',
    issue = { number: 2353, labels: [{ name: 'enhancement' }, { name: 'after-launch' }, { name: 'post-launch' }] } } = {}) {
    const pr = { number: 2455, state: 'open', body, base: { ref: 'main', sha: lagging ? previousBase : base }, head: { sha: head } }
    writeFileSync(eventPath, JSON.stringify({ pull_request: pr, ...(from === undefined ? {} : { changes: { body: { from } } }) }))
    writeFileSync(metadataPath, JSON.stringify({ 'pulls/2455': { ...pr, body: currentBody, base: { ...pr.base, ref: currentTarget } }, 'issues/1895': { number: 1895, labels: [{ name: 'launch' }, { name: 'launch-keep' }] },
      ...(issue ? { 'issues/2353': issue } : {}) }))
  }
  function run(job, needs = {}, overrides = {}) {
    const step = workflow.jobs[job].steps.find((step) => step.run?.startsWith('node '))
    const vars = Object.fromEntries(Object.entries(step.env ?? {}).flatMap(([key, expression]) => {
      const m = /\$\{\{ needs\.([\w-]+)\.(result|outputs\.(\w+)) \}\}/.exec(expression)
      return m ? [[key, (m[3] ? needs[m[1]]?.outputs?.[m[3]] : needs[m[1]]?.result) ?? '']] : []
    }))
    writeFileSync(outputPath, '')
    const child = spawnSync('bash', ['-e', '-c', step.run], { cwd, env: { ...env, ...vars, ...overrides }, encoding: 'utf8' })
    assert.ifError(child.error)
    const text = child.stdout + child.stderr
    const outputs = Object.fromEntries(readFileSync(outputPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => line.split('=')))
    return { status: child.status, result: child.status === 0 ? 'success' : 'failure', outputs, text }
  }
  return { metadata, run, recordedRuns: () => readFileSync(join(cwd, 'web/test/test-runs.log'), 'utf8') }
}

function observed(t, result, status, message) {
  assert.equal(result.status, status, result.text)
  assert.match(result.text, message)
  t.diagnostic(result.text.trim())
}

test('PR verdict passes only a proved no-work scope or a fresh passing tagged worker', (t) => {
  assert.deepEqual(workflow.jobs['tagged-tests'].needs, ['tag-scope', 'tagged-test-worker'])
  assert.equal(workflow.jobs['tagged-tests'].if, "always() && github.event_name == 'pull_request'")
  assert.ok(workflow.on.pull_request.types.includes('edited'))
  const pr = checkout(t)
  pr.metadata('Refs #2353')
  let scope = pr.run('tag-scope')
  assert.equal(scope.outputs.numbers, 'none', scope.text)
  observed(t, pr.run('tagged-tests', { 'tag-scope': scope, 'tagged-test-worker': { result: 'skipped' } }), 0, /verified scope selected no issues/)

  pr.metadata('Refs #2353 and #1895')
  scope = pr.run('tag-scope')
  assert.equal(scope.outputs.numbers, '1895', scope.text)
  const worker = pr.run('tagged-test-worker', { 'tag-scope': scope })
  observed(t, worker, 0, /GATE #1895: PASS/)
  observed(t, pr.run('tagged-tests', { 'tag-scope': scope, 'tagged-test-worker': worker }), 0, /Fresh tagged-test evidence passed for #1895/)

  observed(t, pr.run('tagged-tests', { 'tag-scope': scope, 'tagged-test-worker': worker }, { GITHUB_RUN_ATTEMPT: '2' }), 0, /Fresh tagged-test evidence passed for #1895/)

  pr.metadata('Refs #1895', { from: 'Refs #1895 and #23533' })
  const edited = pr.run('tag-scope')
  assert.equal(edited.outputs.numbers, '1895', edited.text)
  observed(t, pr.run('tagged-tests', { 'tag-scope': edited, 'tagged-test-worker': worker }), 1, /Stale or missing tagged-test worker evidence/)
  observed(t, pr.run('tagged-tests', { 'tag-scope': scope, 'tagged-test-worker': worker }), 1, /Stale or missing tagged-test scope evidence/)
  pr.metadata('Refs #1895', { currentBody: 'Refs #2353' })
  observed(t, pr.run('tag-scope'), 1, /Stale pull request scope/)
})

test('a lagging base snapshot does not hide tags or invalidate the exact merge tree', (t) => {
  const pr = checkout(t)
  pr.metadata('Refs #1895', { lagging: true })
  observed(t, pr.run('tag-scope'), 0, /base tag for a referenced issue/)
  pr.metadata('Refs #1895', { lagging: true, currentTarget: 'release' })
  observed(t, pr.run('tag-scope'), 1, /Stale pull request scope/)
})

test('lost tags fail unless the PR explicitly retires the final tag', (t) => {
  const pr = checkout(t, { removeTag: true })
  for (const body of ['Refs #1895', null, '```\nRetires tagged tests: #1895\n```']) {
    pr.metadata(body)
    const scope = pr.run('tag-scope')
    observed(t, scope, 1, /Missing tagged tests for #1895/)
    observed(t, pr.run('tagged-tests', { 'tag-scope': scope }), 1, /scope did not succeed/)
  }
  pr.metadata('Refs #1895\n\nRetires tagged tests: #1895')
  const retired = pr.run('tag-scope')
  observed(t, retired, 0, /#1895: final tag explicitly retired/)
  observed(t, pr.run('tagged-tests', { 'tag-scope': retired, 'tagged-test-worker': { result: 'skipped' } }), 0, /verified scope selected no issues/)
})

test('issues sharing a test file both get evidence from one execution', (t) => {
  const pr = checkout(t, { shared: true })
  pr.metadata('Refs #1895 and #2353')
  const scope = pr.run('tag-scope')
  const worker = pr.run('tagged-test-worker', { 'tag-scope': scope })
  observed(t, worker, 0, /GATE #1895: PASS[^\n]*\nGATE #2353: PASS/)
  assert.equal(pr.recordedRuns(), 'build\n')
  observed(t, pr.run('tagged-tests', { 'tag-scope': scope, 'tagged-test-worker': worker }), 0, /Fresh tagged-test evidence passed for #1895, #2353/)
})

test('issue metadata can require a new tag, and unreadable metadata makes scope unknown', (t) => {
  const pr = checkout(t)
  pr.metadata('Refs #2353', { issue: { number: 2353, labels: [{ name: 'needs-tagged-tests' }] } })
  observed(t, pr.run('tag-scope'), 1, /Missing tagged tests for #2353/)
  pr.metadata('Refs #2353', { issue: null })
  observed(t, pr.run('tag-scope'), 1, /Could not read current GitHub metadata: issues\/2353/)
})

test('a selected worker must have passed and returned its own revision evidence', (t) => {
  const pr = checkout(t)
  pr.metadata('Refs #1895')
  const scope = pr.run('tag-scope')
  assert.equal(scope.outputs.numbers, '1895', scope.text)
  for (const result of ['skipped', 'neutral', 'failure', 'cancelled', '']) {
    observed(t, pr.run('tagged-tests', { 'tag-scope': scope, 'tagged-test-worker': { result } }), 1, /Selected tagged-test worker did not pass/)
  }
  observed(t, pr.run('tagged-tests', { 'tag-scope': scope, 'tagged-test-worker': { result: 'success' } }), 1, /Stale or missing tagged-test worker evidence/)

  const broken = checkout(t, { failCheck: true })
  broken.metadata('Refs #1895')
  const brokenScope = broken.run('tag-scope')
  const worker = broken.run('tagged-test-worker', { 'tag-scope': brokenScope })
  observed(t, worker, 1, /GATE #1895: FAIL/)
  assert.deepEqual(worker.outputs, {})
  observed(t, broken.run('tagged-tests', { 'tag-scope': brokenScope, 'tagged-test-worker': worker }), 1, /Selected tagged-test worker did not pass/)
})

// The read-only audit must not treat a deliberate manual-only CRM skip as a test success.
test('only CRM skips from an exact-head acceptance-gate PR run are planned', (t) => {
  const head = 'e4a06c6265e36b85bbf56e6663705ecdcb751c28'
  const run = { id: 51107324276, head_sha: head, path: '.github/workflows/acceptance-gate.yml', event: 'pull_request', check_suite_id: 138080821520 }
  const checks = [['crm-sandbox-preflight', 157818088802], ['crm-sandbox-acceptance', 157818089491]].map(([name, id]) => ({
    name, id, head_sha: head, status: 'completed', conclusion: 'skipped', app: { id: 15368 }, check_suite: { id: 138080821520 },
    details_url: `https://github.com/example/project/actions/runs/${run.id}/job/${id}`,
  }))
  const read = ({ current = checks, prior = [], source = run, tier = 'ready' } = {}) => audit({
    repo: 'example/project', tier, head, required: checks.map(({ name }) => ({ context: name, app_id: 15368 })), expected: [],
    checks: current, statuses: [], staleChecks: prior, runs: new Map([[String(run.id), source]]),
  })
  function result(input, expected, observed) {
    const rows = read(input)
    assert.deepEqual(rows.map((row) => [row.result, row.observed]), checks.map(() => [expected, observed]))
    t.diagnostic(`${checks.map(({ name }) => name).join(', ')}: ${expected} (observed ${observed ?? 'none'})`)
  }
  result({}, 'skipped as planned', 'skipped')
  result({ source: { ...run, event: 'workflow_dispatch' } }, 'unexpectedly skipped', 'skipped')
  result({ source: { ...run, check_suite_id: 138079618004 } }, 'unexpectedly skipped', 'skipped')
  result({ source: { ...run, head_sha: '845177ae87a72b538bb8d6695fa5229b91b6c5b9' } }, 'unexpectedly skipped', 'skipped')
  result({ tier: 'merge-group' }, 'unexpectedly skipped', 'skipped')
  result({ current: checks.map((check) => ({ ...check, conclusion: 'neutral' })) }, 'unexpectedly skipped', 'neutral')
  result({ current: [] }, 'missing or not run', null)
  result({ current: [], prior: checks.map((check) => ({ ...check, head_sha: '845177ae87a72b538bb8d6695fa5229b91b6c5b9' })) }, 'stale', null)
})
