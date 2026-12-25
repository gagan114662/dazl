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
  const push = () => spawnSync('bash', [join(root, '.githooks/pre-push')], { cwd: scratch, env, encoding: 'utf8' })

  spawnSync('sh', ['-c', scripts.prepare], { cwd: join(scratch, 'web'), env })
  assert.equal(execFileSync('git', ['config', 'core.hooksPath'], { cwd: scratch, env, encoding: 'utf8' }).trim(), '.githooks')
  execFileSync('git', ['config', 'core.hooksPath', 'mine'], { cwd: scratch, env })
  spawnSync('sh', ['-c', scripts.prepare], { cwd: join(scratch, 'web'), env })
  assert.equal(execFileSync('git', ['config', 'core.hooksPath'], { cwd: scratch, env, encoding: 'utf8' }).trim(), 'mine', 'a value someone chose is kept')
  commit('docs/note.md')
  assert.equal(push().status, 0, 'a change outside web/ and .github/ has nothing to check')
  commit('web/lib/x.ts')
  const stale = push()
  assert.match(stale.stdout, /npm --prefix web run -s check:push/)
  assert.equal(stale.status, 7, 'a stale list stops the push')
  writeFileSync(join(scratch, 'web/lib/x.ts'), 'fixed but not committed')
  const dirty = push()
  assert.equal(dirty.status, 1); assert.match(dirty.stdout, /commit or stash/)
  git('checkout', '--', 'web/lib/x.ts')
  git('update-ref', '-d', 'refs/remotes/origin/main')
  assert.equal(push().status, 7, 'with nothing to compare with, the check still runs')
  assert.ok(scripts['check:push'])
})
