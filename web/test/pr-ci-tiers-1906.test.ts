import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import test from 'node:test'

type Step = { 'working-directory'?: string; if?: string; run?: string }
type Job = { name?: string; if?: string; env?: Record<string, string>; needs?: string[]; steps: Step[] }
type Workflow = { on: { pull_request: { types: string[]; paths?: string[] } }; env?: Record<string, string>; jobs: Record<string, Job> }
const { load } = createRequire(import.meta.url)('js-yaml') as { load: (yaml: string) => unknown }
const read = (name: string) => load(readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8')) as Workflow
// #1906: before the label these jobs are skipped, never red. GitHub counts a skipped REQUIRED check as passed, so the skipped job
// must not carry the required name: the required check stays unreported and keeps blocking the merge.
const bare = (expression: string) => expression.replace(/^\$\{\{ | \}\}$/g, '')
function assertDefersWithoutRed(id: string, job: Job, tier: string) {
  assert.equal(job.if, `\${{ !cancelled() && (${bare(tier)}) }}`, `${id} is skipped, not failed, before the label`)
  assert.equal(job.name, `\${{ '${id} deferred until ready-to-merge' && (${bare(tier)}) && '${id}' || '${id} (deferred until ready-to-merge)' }}`, `${id} never reports the required name while deferred`)
}
const labelled = "${{ github.event_name == 'push' || github.event_name == 'merge_group' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main') || contains(github.event.pull_request.labels.*.name, 'ready-to-merge') || contains(github.event.pull_request.labels.*.name, 'quest-approved') }}"
// DAZL-6: the required checks of all three workflows run in full on every pull request that is ready for review, with no label step; only a
// draft, which cannot merge, is deferred until it is labelled or marked ready.
const fullWeb = labelled.replace("contains(github.event.pull_request.labels.*.name, 'ready-to-merge')", "(github.event_name == 'pull_request' && github.event.pull_request.draft == false) || contains(github.event.pull_request.labels.*.name, 'ready-to-merge')")

for (const name of ['web-ci', 'release-gate', 'release-preflight']) {
  test(`#1906 ${name} starts on label changes and on workflow-only PRs`, () => {
    const workflow = read(name)
    if (name === 'web-ci') assert.deepEqual(workflow.on.pull_request.paths, ['load/**', '**'])
    else assert.equal(workflow.on.pull_request.paths, undefined)
    assert.ok(workflow.on.pull_request.types.includes('labeled'))
    assert.ok(workflow.on.pull_request.types.includes('unlabeled'))
    for (const type of ['ready_for_review', 'converted_to_draft']) assert.ok(workflow.on.pull_request.types.includes(type), `a draft marked ready starts the full tier (${type})`)
  })
}

test('#1906 required database checks are skipped under another name on an unlabeled PR and require passing shards on a labeled PR', () => {
  const { jobs } = read('web-ci')
  for (const shard of ['sqlite-shard', 'postgres-shard']) assert.equal(jobs[shard].if, `\${{ (${bare(fullWeb)}) && needs.scope.outputs.web != 'false' }}`)
  assert.equal(jobs['backup-tests'].if, `\${{ (${bare(fullWeb)}) && needs.scope.outputs.backup == 'true' }}`)
  assert.equal(jobs['fast-pr'].if, "github.event_name == 'pull_request'")
  const steps = jobs['fast-pr'].steps.map(step => step.run).join('\n')
  assert.match(steps, /eslint/)
  assert.match(steps, /npm run check:unused/)
  assert.match(steps, /affected-tests\.mjs/)
  for (const name of ['test-sqlite', 'test-postgres']) {
    const job = jobs[name]
    assertDefersWithoutRed(name, job, fullWeb)
    assert.ok(job.needs?.includes('fast-pr'))
    assert.equal(job.env?.FULL_CI, fullWeb)
    const script = job.steps[0].run!
    for (const [tier, fast, shards, expected, web] of [
      ['false', 'success', 'skipped', 1, 'true'], ['false', 'failure', 'skipped', 1, 'true'],
      ['true', 'success', 'success', 0, 'true'], ['true', 'skipped', 'success', 0, 'true'],
      ['true', 'success', 'skipped', 1, 'true'], ['true', 'success', 'failure', 1, 'true'],
      // no web change: the shards are skipped on purpose, but fast-pr must still pass; an unknown scope or a push never passes this way
      ['true', 'success', 'skipped', 0, 'false'], ['true', 'failure', 'skipped', 1, 'false'], ['true', 'success', 'failure', 1, 'false'],
      ['true', 'success', 'skipped', 1, ''], ['true', 'skipped', 'skipped', 1, 'false'], ['false', 'success', 'skipped', 1, 'false'],
    ] as const) {
      const run = spawnSync('bash', ['-e', '-c', script], {
        encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '/dev/null', FULL_CI: tier, FAST: fast, SHARDS: shards, WEB: web, EVENT: fast === 'skipped' ? 'push' : 'pull_request', BACKUP: 'success', BACKUP_NEEDED: 'true' },
      })
      assert.equal(run.status, expected, run.stdout + run.stderr)
    }
  }
  // the backup tests' own job: a failed or cancelled one fails test-sqlite; a skipped one passes only when scope said no backup change
  const sqlite = jobs['test-sqlite']
  assert.ok(sqlite.needs?.includes('backup-tests'))
  for (const [backup, needed, expected] of [
    ['success', 'true', 0], ['success', 'false', 0], ['skipped', 'false', 0],
    ['skipped', 'true', 1], ['skipped', '', 1], ['failure', 'true', 1], ['failure', 'false', 1], ['cancelled', 'true', 1],
  ] as const) {
    const run = spawnSync('bash', ['-e', '-c', sqlite.steps[0].run!], {
      encoding: 'utf8', env: { ...process.env, GITHUB_STEP_SUMMARY: '/dev/null', FULL_CI: 'true', FAST: 'success', SHARDS: 'success', WEB: 'true', EVENT: 'pull_request', BACKUP: backup, BACKUP_NEEDED: needed },
    })
    assert.equal(run.status, expected, `${backup}/${needed}: ${run.stdout}${run.stderr}`)
  }
})

for (const [name, jobs] of [['release-gate', ['browser', 'migrations', 'package', 'package-staging']], ['release-preflight', ['fail-closed']]] as const) {
  test(`#1906 ${name} keeps required check names and reports deferral without heavy steps`, () => {
    const workflow = read(name)
    assert.equal(workflow.env?.FULL_CI, fullWeb)
    for (const id of jobs) {
      const [deferred, ...heavy] = workflow.jobs[id].steps
      assert.equal(deferred.if, "env.FULL_CI != 'true'")
      assert.match(deferred.run ?? '', /full suite deferred until ready-to-merge/)
      assert.ok(heavy.length > 0 && heavy.every(step => step.if?.includes("env.FULL_CI == 'true'")))
    }
  })
}

test('#1906 an unlabeled PR never reports a passing or failing full-suite check', () => {
  const gate = read('web-ci').jobs['full-suite']
  assert.ok(gate, 'branch protection needs a full-suite check')
  assertDefersWithoutRed('full-suite', gate, fullWeb)
  assert.equal(gate.env?.FULL_CI, fullWeb)
  assert.deepEqual(gate.needs, ['test-sqlite', 'test-postgres'])
  const script = gate.steps[0].run!
  for (const [tier, sqlite, postgres, expected] of [
    ['false', 'success', 'success', 1],
    ['true', 'success', 'success', 0],
    ['true', 'failure', 'success', 1],
    ['true', 'success', 'skipped', 1],
  ] as const) {
    const run = spawnSync('bash', ['-e', '-c', script], {
      encoding: 'utf8',
      env: { ...process.env, FULL_CI: tier, SQLITE: sqlite, POSTGRES: postgres },
    })
    assert.equal(run.status, expected, run.stdout + run.stderr)
    if (tier === 'false') assert.match(run.stdout, /add ready-to-merge or quest-approved/i)
  }
})

test('web scope keeps the tier and widens backup coverage for unclassified paths', () => {
  const script = read('web-ci').jobs.scope.steps.at(-1)!.run!
  const source = fileURLToPath(new URL('../..', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'scope-'))
  const env = { ...process.env }
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete env[key]
  const git = (...args: string[]) => {
    const run = spawnSync('git', ['-c', 'user.name=CI fixture', '-c', 'user.email=ci@invalid.test', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, env, encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    return run.stdout.trim()
  }
  const copy = (path: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    copyFileSync(join(source, path), join(dir, path))
  }
  try {
    git('init', '-q')
    for (const path of ['.github/scripts/pr-merge-base.mjs', '.github/scripts/ci-coverage-plan.mjs', '.github/scripts/affected-tests.mjs', '.github/ci/backup-tests.txt', 'ops/prod/deploy-prod.sh', 'docs/STAGING.md', 'README.md', 'web/lib/auth-gate.ts', '.github/workflows/web-ci.yml', 'web/README.md', 'ops/backup/code-trust.sh']) copy(path)
    for (const file of readdirSync(join(source, 'web/test')).filter(name => /\.test\.(ts|mjs)$/.test(name))) copy(`web/test/${file}`)
    git('add', '.'); git('commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    for (const [index, [files, web, backup]] of ([
      [['ops/prod/deploy-prod.sh', 'docs/STAGING.md', 'README.md'], 'false', 'true'],
      [['docs/STAGING.md', 'README.md'], 'false', 'false'],
      [['web/lib/auth-gate.ts'], 'true', 'true'],
      [['.github/workflows/web-ci.yml'], 'true', 'true'],
      [['web/README.md'], 'true', 'true'],
      [['ops/backup/code-trust.sh'], 'false', 'true'],
      [['web/test/offhost-s3-1080.test.ts'], 'true', 'true'],
    ] as const).entries()) {
      git('checkout', '--detach', base); git('checkout', '-qb', `case-${index}`)
      for (const file of files) appendFileSync(join(dir, file), '\n')
      git('add', '.'); git('commit', '-qm', 'change')
      const head = git('rev-parse', 'HEAD')
      git('checkout', '--detach', base); git('merge', '--no-ff', '-qm', 'merge', head)
      const merge = git('rev-parse', 'HEAD')
      const out = join(dir, '.git', 'out'); writeFileSync(out, '')
      const run = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: join(dir, '.git', 'summary'), GITHUB_SHA: merge, PR_HEAD_SHA: head, PR_EVENT_BASE_SHA: base } })
      assert.equal(run.status, 0, run.stderr)
      assert.equal(readFileSync(out, 'utf8').trim(), `base=${base}\nweb=${web}\nbackup=${backup}`, files.join())
    }
    const out = join(dir, '.git', 'out'); writeFileSync(out, '')
    const push = spawnSync('bash', ['-e', '-c', script], { cwd: dir, encoding: 'utf8', env: { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_OUTPUT: out } })
    assert.equal(push.status, 0, push.stderr)
    assert.equal(readFileSync(out, 'utf8').trim(), 'web=true\nbackup=true')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('#1906 a run cancelled by a newer one leaves no red budget check', () => {
  assert.equal(read('web-ci').jobs['pr-budget'].if, "${{ !cancelled() && github.event_name == 'pull_request' }}")
})

for (const name of ['release-gate', 'release-preflight']) {
  test(`#1906 ${name} can report full-suite deferral without a checkout`, () => {
    const deferred = Object.entries(read(name).jobs).flatMap(([id, job]) =>
      job.steps.filter(step => step.run?.includes('full suite deferred until ready-to-merge'))
        .map(step => ({ id, step })))
    assert.ok(deferred.length, 'the workflow reports full-suite deferral')
    for (const { id, step } of deferred) {
      assert.equal(step['working-directory'], '.', `${id} must run from the runner workspace root`)
    }
  })
}

// A job that is green without doing its work let 35 breakages onto main. This reads every workflow, so a new one is covered too.
test('no job defers its work on a pull request that is ready for review', () => {
  const dir = new URL('../../.github/workflows/', import.meta.url)
  // Full work must name the ready state; a cheap step meant for drafts must name the draft state. A label alone decides neither.
  const names = /github\.event\.pull_request\.draft == (?:false|true && )/
  for (const file of readdirSync(dir).filter(name => name.endsWith('.yml'))) {
    const workflow = load(readFileSync(new URL(file, dir), 'utf8')) as Workflow
    const conditions = [...Object.values(workflow.env ?? {}), ...Object.values(workflow.jobs).flatMap(job => [job.if, ...Object.values(job.env ?? {}), ...(job.steps ?? []).map(step => step.if)])]
    for (const condition of conditions) if (String(condition).includes("'ready-to-merge')")) assert.match(String(condition), names, `${file}: ${condition}`)
  }
})
