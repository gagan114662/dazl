import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../..', import.meta.url))

test('The CI gates setup runs the pre-commit hook for staged web changes', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'dazl-pre-commit-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PATH: process.env.PATH,
    HOME: scratch,
    LC_ALL: 'C',
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env })
  const webFile = 'web/scripts/check-unused.mjs'
  git(root, 'checkout-index', `--prefix=${scratch}${sep}`, '--', '.githooks/pre-commit', webFile)
  git(scratch, 'init', '--quiet', '--template=')
  git(scratch, 'config', 'core.hooksPath', '.githooks')
  git(scratch, 'add', '--', webFile)

  const commit = spawnSync('git', [
    '-c', 'user.name=Hook test',
    '-c', 'user.email=hook-test@example.invalid',
    'commit', '-m', 'Stage a web file',
  ], { cwd: scratch, encoding: 'utf8', env })
  assert.ifError(commit.error)
  assert.equal(commit.status, 1, `${commit.stdout}${commit.stderr}`)
  assert.match(commit.stderr, /^pre-commit: run 'npm ci' in web\/ first$/m)
})

test('installing web/ turns the hooks on, and the pre-push hook runs only the lists check, only for a web or CI change', (t) => {
  const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts as Record<string, string>
  const scratch = mkdtempSync(join(tmpdir(), 'dazl-pre-push-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', PATH: `${join(scratch, 'bin')}:${process.env.PATH}`, HOME: scratch, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' }
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: scratch, env, encoding: 'utf8' }).trim()
  const commit = (path: string) => { mkdirSync(dirname(join(scratch, path)), { recursive: true }); writeFileSync(join(scratch, path), path); git('add', '--', path); git('commit', '-qm', path) }
  git('init', '-q', '-b', 'main'); commit('README.md'); git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  mkdirSync(join(scratch, 'web/node_modules'), { recursive: true }); mkdirSync(join(scratch, 'bin'))
  // stands in for npm: says what it was asked to run, and fails as a stale list would
  writeFileSync(join(scratch, 'bin/npm'), '#!/bin/sh\necho "npm $*"\nexit 7\n', { mode: 0o755 })
  const zero = '0'.repeat(40)
  // git passes the hook one line per ref it pushes: local ref, local sha, remote ref, remote sha
  const push = (input = `refs/heads/main ${git('rev-parse', 'HEAD')} refs/heads/main ${zero}\n`) => spawnSync('bash', [join(root, '.githooks/pre-push')], { cwd: scratch, env, encoding: 'utf8', input })
  const hooksPath = (e: NodeJS.ProcessEnv) => spawnSync('git', ['config', 'core.hooksPath'], { cwd: scratch, env: e, encoding: 'utf8' }).stdout.trim()

  const machine = join(scratch, 'machine.gitconfig')
  writeFileSync(machine, '[core]\n\thooksPath = /machine/hooks\n')
  const kept = spawnSync('sh', ['-c', scripts.prepare], { cwd: join(scratch, 'web'), env: { ...env, GIT_CONFIG_GLOBAL: machine }, encoding: 'utf8' })
  assert.equal(hooksPath({ ...env, GIT_CONFIG_GLOBAL: machine }), '/machine/hooks', 'a hooks path set for the whole machine is kept')
  assert.match(kept.stdout, /dazl hooks are off: core.hooksPath is already \/machine\/hooks/, 'and installing says the hooks are off')
  spawnSync('sh', ['-c', scripts.prepare], { cwd: join(scratch, 'web'), env })
  assert.equal(hooksPath(env), '.githooks')
  assert.equal(spawnSync('sh', ['-c', scripts.prepare], { cwd: join(scratch, 'web'), env, encoding: 'utf8' }).stdout, '', 'installing again with the hooks on says nothing')
  execFileSync('git', ['config', 'core.hooksPath', 'mine'], { cwd: scratch, env })
  spawnSync('sh', ['-c', scripts.prepare], { cwd: join(scratch, 'web'), env })
  assert.equal(hooksPath(env), 'mine', 'a value someone chose is kept')
  commit('docs/note.md')
  assert.equal(push().status, 0, 'a change outside web/ and .github/ has nothing to check')
  commit('web/lib/x.ts')
  const stale = push()
  assert.match(stale.stdout, /npm --prefix web run -s check:push/)
  assert.equal(stale.status, 7, 'a stale list stops the push')
  assert.equal(push('').status, 0, 'nothing pushed, nothing to check')
  assert.equal(push(`(delete) ${zero} refs/heads/old ${git('rev-parse', 'HEAD')}\n`).status, 0, 'deleting a branch pushes no code')
  const web = git('rev-parse', 'HEAD')
  git('checkout', '-q', 'HEAD~1')
  const other = push(`refs/heads/main ${web} refs/heads/main ${zero}\n`)
  assert.equal(other.status, 0, 'a commit that is not checked out cannot be checked from disk')
  assert.match(other.stdout, /refs\/heads\/main is not checked out, so its lists are checked when CI runs the full suite/)
  git('checkout', '-q', web)
  git('tag', '-a', '-m', 'v', 'v1')
  assert.notEqual(git('rev-parse', 'v1'), web, 'an annotated tag has its own sha')
  const tag = push(`refs/tags/v1 ${git('rev-parse', 'v1')} refs/tags/v1 ${zero}\n`)
  assert.equal(tag.status, 7, 'a tag of the checked-out commit is checked like the commit')
  writeFileSync(join(scratch, 'web/lib/x.ts'), 'fixed but not committed')
  const dirty = push()
  assert.equal(dirty.status, 1); assert.match(dirty.stdout, /commit, stash or ignore/)
  git('checkout', '--', 'web/lib/x.ts')
  writeFileSync(join(scratch, 'web/lib/new.ts'), 'a new file not added')
  const untracked = push()
  assert.equal(untracked.status, 1, 'a file on disk that is not committed would differ in CI'); assert.match(untracked.stdout, /commit, stash or ignore/)
  git('config', 'status.showUntrackedFiles', 'no')
  assert.equal(push().status, 1, 'a setting that hides untracked files from git status does not hide them here')
  git('config', '--unset', 'status.showUntrackedFiles')
  rmSync(join(scratch, 'web/lib/new.ts'))
  git('update-ref', '-d', 'refs/remotes/origin/main')
  assert.equal(push().status, 7, 'with nothing to compare with, the check still runs')
  // the hook runs the lists check as CI's tests run, on every one of the seven list files
  assert.match(scripts['check:push'], /^SITECRAWL_ENABLED=0 NEWS_SEARCH_ENABLED=0 node /)
  assert.match(scripts.test, /^SITECRAWL_ENABLED=0 NEWS_SEARCH_ENABLED=0 node /)
  for (const file of ['client-import-boundary', 'ops-sentry', 'pg-inventory', 'pg-sql-audit', 'preview-pipeline-fail-closed', 'request-log', 'tenant-isolation-manifest']) {
    assert.ok(scripts['check:push'].includes(` test/${file}.test.ts`), `check:push runs ${file}`)
  }
})
