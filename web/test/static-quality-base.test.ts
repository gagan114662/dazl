// static-quality compares what would land on main: GitHub's merge of the PR into the current main, against that main. A PR that is only
// behind main must not fail (40 of 60 failures, Dec 22 to 25), and a comparison with any other history still must.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'

interface Step { name?: string; env?: Record<string, string>; uses?: string; run?: string; with?: Record<string, unknown> }
const { load } = createRequire(import.meta.url)('js-yaml') as { load: (yaml: string) => unknown }
const steps = (load(readFileSync(new URL('../../.github/workflows/static-quality.yml', import.meta.url), 'utf8')) as { jobs: Record<string, { steps: Step[] }> }).jobs['static-quality'].steps
const step = steps.find(s => s.name?.startsWith('Resolve exact comparison'))!, script = step.run!

test('static-quality checks the merge GitHub would land, and accepts a PR that is behind main', () => {
  assert.equal(steps.find(s => s.uses?.startsWith('actions/checkout'))!.with!.ref, '${{ github.sha }}')
  assert.equal(step.env!.PR_HEAD, '${{ github.event.pull_request.head.sha }}')
  const dir = mkdtempSync(join(tmpdir(), 'static-quality-'))
  const clean: NodeJS.ProcessEnv = { NODE_ENV: 'test', PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' }
  try {
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', env: clean, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    const commit = (file: string) => { writeFileSync(join(dir, file), file); git('add', '.'); git('commit', '-qm', file); return git('rev-parse', 'HEAD') }
    git('init', '-q', '-b', 'main')
    const first = commit('first')
    git('checkout', '-qb', 'pr'); const head = commit('change')
    git('checkout', '-q', 'main'); const main = commit('newer')      // main moves on: the PR is now behind it
    git('merge', '-q', '--no-ff', '-m', 'merge', 'pr'); const merge = git('rev-parse', 'HEAD')
    git('checkout', '-qf', main)
    const three = git('commit-tree', `${merge}^{tree}`, '-p', main, '-p', head, '-p', first, '-m', 'three parents')
    const newest = commit('newest')
    git('checkout', '-q', '--orphan', 'other'); const other = commit('unrelated')

    const resolve = (at: string, base: string, prHead: string) => {
      git('checkout', '-qf', at)
      const env = join(dir, '..', `${merge}.env`)
      writeFileSync(env, '')
      const r = spawnSync('bash', ['-c', script], { cwd: dir, encoding: 'utf8', env: { ...clean, BASE: base, PR_HEAD: prHead, GITHUB_ENV: env } })
      const out = readFileSync(env, 'utf8').trim()
      rmSync(env)
      return { ok: r.status === 0, base: out.replace('QUALITY_BASE=', '') }
    }
    assert.deepEqual(resolve(merge, main, head), { ok: true, base: main }, 'a PR behind main is compared with the main it would land on')
    assert.deepEqual(resolve(merge, first, head), { ok: true, base: main }, 'the event may name an older main')
    assert.equal(resolve(merge, newest, head).ok, false, 'a newer main than the merge was made on is refused, as web-ci refuses it')
    assert.equal(resolve(merge, main, first).ok, false, 'the merge of another commit is not this PR')
    assert.equal(resolve(three, main, head).ok, false, 'a merge of three commits is refused')
    assert.equal(resolve(merge, other, head).ok, false, 'a base from another history is refused')
    assert.equal(resolve(head, main, head).ok, false, 'a commit that is not a merge is refused')
    assert.deepEqual(resolve(merge, main, ''), { ok: true, base: main }, 'a push to main compares with the commit before it')
    assert.equal(resolve(head, main, '').ok, false, 'a push still needs its base in its own history')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
