import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join, sep } from 'node:path'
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
