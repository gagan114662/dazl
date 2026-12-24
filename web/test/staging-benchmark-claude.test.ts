// #2684: the matched staging benchmark runs on a Linux server on the operator's Claude subscription, with no Mac, no Codex and no API
// key. Each case starts the runner the way an operator does, beside a stand-in `claude` that answers only the two sign-in questions
// (`--version`, `auth status`) and fails anything else, so no model is ever asked. A stand-in `codex` first on PATH records any call.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const web = resolve(import.meta.dirname, '..')
const runner = join(web, 'scripts/staging-benchmark.mts')
const caseId = (JSON.parse(readFileSync(join(web, '../bench/prompts.json'), 'utf8')) as { cases: { id: string }[] }).cases[0].id
const subscription = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'max' }

function start(t: TestContext, login: object, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dazl-bench-claude-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const asked = join(dir, 'asked'), cli = join(dir, 'claude'), bin = join(dir, 'bin'), codexAsked = join(dir, 'codex-asked')
  mkdirSync(bin)
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\necho "$*" >> '${codexAsked}'\nexit 3\n`)
  chmodSync(join(bin, 'codex'), 0o755)
  writeFileSync(cli, `#!/bin/sh\necho "$*" >> '${asked}'\ncase "$1" in\n  --version) echo '2.1.3 (Claude Code)' ;;\n  auth) echo '${JSON.stringify(login)}' ;;\n  *) exit 3 ;;\nesac\n`)
  chmodSync(cli, 0o755)
  // Each build is a tarball whose checksum file does not match it, so a run that gets past the sign-in stops at the first build check.
  const bundles = ['base', 'candidate'].map(side => {
    const bundle = join(dir, side)
    mkdirSync(bundle)
    writeFileSync(join(bundle, 'staging-app.tgz'), side)
    writeFileSync(join(bundle, 'staging-app.tgz.sha256'), `${'0'.repeat(64)}  staging-app.tgz\n`)
    return bundle
  })
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', runner, 'a'.repeat(40), 'b'.repeat(40), ...bundles, caseId], {
    cwd: web, encoding: 'utf8', timeout: 60_000,
    env: { NODE_ENV: 'test', PATH: `${bin}:/usr/bin:/bin`, HOME: dir, TMPDIR: dir, USER: 'bench', DAZL_BENCH_CLAUDE_CLI: cli, ...env } })
  assert.equal(existsSync(codexAsked), false, 'Codex is never asked')
  return { status: run.status, stdout: run.stdout, stderr: run.stderr.trim(), asked: existsSync(asked) ? readFileSync(asked, 'utf8').trim().split('\n') : [] }
}

test('On a Linux server with no Codex, a Claude subscription sign-in lets the run go on to check its builds', t => {
  const run = start(t, subscription)
  assert.deepEqual(run.asked, ['--version', 'auth status'], 'the sign-in is read from the Claude CLI, and nothing else is asked of it')
  assert.equal(run.stderr, 'artifact_checksum_mismatch', 'neither the platform nor a missing Codex stops it')
  assert.equal(run.status, 1)
  assert.equal(run.stdout, '', 'no case started')
})

test('A signed-out Claude CLI stops the run before any build is read', t => {
  const run = start(t, { loggedIn: false })
  assert.deepEqual([run.status, run.stderr], [1, 'claude_subscription_login_unavailable'])
  assert.deepEqual(run.asked, ['--version', 'auth status'])
})

test('A Claude CLI signed in with an API key is refused: no API fallback', t => {
  const run = start(t, { ...subscription, authMethod: 'api_key', subscriptionType: null })
  assert.deepEqual([run.status, run.stderr], [1, 'claude_subscription_login_unavailable'])
})

test('CI is still refused, before the Claude CLI is asked anything', t => {
  for (const ci of ['CI', 'GITHUB_ACTIONS'].map(name => ({ [name]: 'true' }))) {
    const run = start(t, subscription, ci)
    assert.equal(run.status, 1, JSON.stringify(ci))
    assert.match(run.stderr, /^usage\b/)
    assert.deepEqual(run.asked, [])
  }
})

test('The dazl production and staging box is refused, before the Claude CLI is asked anything', t => {
  const marker = join(mkdtempSync(join(tmpdir(), 'dazl-box-')), 'dazl-staging')
  t.after(() => rmSync(resolve(marker, '..'), { recursive: true, force: true }))
  writeFileSync(marker, '')
  const run = start(t, subscription, { DAZL_BOX_MARKERS: marker })
  assert.equal(run.status, 1)
  assert.match(run.stderr, /^refused_on_dazl_box/)
  assert.deepEqual(run.asked, [])
})
