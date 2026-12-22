// Key-recovery drill script (issue #696; scripts/backup/run-key-drill.sh), end to end on synthetic data with throwaway
// keys, as release-gate runs it. A production-shaped backup (test/helpers/recovery-fixture.mts) is copied off-host by the
// shipped ops/backup/offhost-copy.sh and the secrets/config by scripts/backup/config-backup.mts; the three keys are then
// placed in a scratch drill folder exactly as the captain's are (mode 700 folder, mode 600 files), and the script runs.
// Proves: the refusals name the problem before any drill runs; a good set of keys prints PASS, exits 0 and writes the
// report; a wrong config identity prints the failed step and exits 1; the delete offer keeps the keys on n and removes
// them on y; no key or secret value reaches any output, log or report. NOT part of `npm test`; with age installed:
//   npm run test:smoke:key-drill
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { root, notRun } from './harness.mjs'

if (spawnSync('age', ['--version']).status !== 0) notRun('age is not installed (apt install age)')
const nodeMajor = spawnSync(process.execPath, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8' }).stdout.trim()
if (nodeMajor !== '22') notRun(`the drill runs on Node 22 (this smoke runs on ${nodeMajor})`)
const { fixtureBackup } = await import('../helpers/recovery-fixture.mts')
const script = path.join(root, 'scripts/backup/run-key-drill.sh')
const T = mkdtempSync(path.join(tmpdir(), 'dazl-key-drill-smoke-'))
const seen = [] // every stdout, stderr, log and report text the script or drill wrote, for the no-key check
try {
  const fx = await fixtureBackup(path.join(T, 'old-host'))
  const pair = name => {
    const id = path.join(T, `${name}-identity.txt`), pub = path.join(T, `${name}-recipients.txt`)
    assert.equal(spawnSync('age-keygen', ['-o', id]).status, 0); chmodSync(id, 0o600)
    writeFileSync(pub, readFileSync(id, 'utf8').match(/public key: (age1\S+)/)[1] + '\n')
    return { id, pub, text: readFileSync(id, 'utf8') }
  }
  const data = pair('data'), cfg = pair('config'), wrong = pair('wrong')
  // the drill folder the script expects: web/ is this checkout, offhost/ is the local copy of the off-host destination
  const home = path.join(T, 'drill'); mkdirSync(home)
  symlinkSync(root, path.join(home, 'web'))
  const offhost = path.join(home, 'offhost'); mkdirSync(offhost)
  const ledger = path.join(T, 'tombstones.jsonl'); writeFileSync(ledger, '')
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, OFFHOST_AGE_RECIPIENTS: data.pub, OFFHOST_DEST: offhost, DAZL_TOMBSTONE_LEDGER: ledger }
  const copy = spawnSync('bash', [path.join(root, '../ops/backup/offhost-copy.sh'), fx.backup], { encoding: 'utf8', env })
  assert.equal(copy.status, 0, copy.stdout + copy.stderr)
  const etc = path.join(T, 'etc'); mkdirSync(etc)
  writeFileSync(path.join(etc, 'env'), `NODE_ENV=production\nDAZL_MASTER_KEY=${fx.key}\nSTRIPE_SECRET_KEY=sk_test_synthetic\n`)
  writeFileSync(path.join(etc, 'Caddyfile'), 'dazl.ai {\n  reverse_proxy 127.0.0.1:3100\n}\n')
  const cb = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/backup/config-backup.mts'], { cwd: root, encoding: 'utf8', env: { ...env, CONFIG_FILES: `${etc}/env ${etc}/Caddyfile`, CONFIG_AGE_RECIPIENTS: cfg.pub } })
  assert.equal(cb.status, 0, cb.stdout + cb.stderr)
  rmSync(path.join(T, 'old-host', 'live'), { recursive: true, force: true }); rmSync(path.join(T, 'old-host', 'backups'), { recursive: true, force: true })

  const keys = path.join(home, 'keys')
  const placeKeys = () => {
    rmSync(keys, { recursive: true, force: true }); mkdirSync(keys, { mode: 0o700 }); chmodSync(keys, 0o700)
    for (const [f, text] of [['data-identity.txt', data.text], ['config-identity.txt', cfg.text], ['master.key', fx.key + '\n']]) {
      writeFileSync(path.join(keys, f), text, { mode: 0o600 }); chmodSync(path.join(keys, f), 0o600)
    }
  }
  const report = path.join(home, 'key-drill-report.json')
  const run = (answer, extraEnv = {}, pathValue = process.env.PATH) => {
    const r = spawnSync('/bin/bash', [script], { encoding: 'utf8', input: answer === undefined ? '' : answer + '\n', timeout: 900_000,
      env: { ...env, PATH: pathValue, DAZL_NODE: process.execPath, DAZL_KEYDRILL_HOME: home, ...extraEnv } })
    seen.push(r.stdout, r.stderr)
    return r
  }
  const logsOf = () => readdirSync(home).filter(f => /^key-drill-.*\.log$/.test(f)).map(f => readFileSync(path.join(home, f), 'utf8'))
  const reportText = () => existsSync(report) ? readFileSync(report, 'utf8') : ''

  // 1. refusals: each names the problem, exits non-zero, and writes no report
  placeKeys(); chmodSync(path.join(keys, 'master.key'), 0o644)
  let r = run('n'); assert.equal(r.status, 2, r.stdout + r.stderr); assert.match(r.stderr, /master\.key must be mode 600/); assert.ok(!existsSync(report))
  placeKeys(); rmSync(path.join(keys, 'config-identity.txt'))
  r = run('n'); assert.equal(r.status, 2); assert.match(r.stderr, /config-identity\.txt is missing/); assert.ok(!existsSync(report))
  placeKeys(); chmodSync(keys, 0o755)
  r = run('n'); assert.equal(r.status, 2); assert.match(r.stderr, /keys folder must be mode 700/); assert.ok(!existsSync(report))
  placeKeys(); r = run('n', { DAZL_NODE: path.join(T, 'missing-node') }); assert.equal(r.status, 2); assert.match(r.stderr, /DAZL_NODE is not an executable/)
  const fakeNode = path.join(T, 'node20'); writeFileSync(fakeNode, '#!/bin/sh\necho 20\n'); chmodSync(fakeNode, 0o755)
  r = run('n', { DAZL_NODE: fakeNode }); assert.equal(r.status, 2); assert.match(r.stderr, /DAZL_NODE must be Node 22 \(found major 20\)/)
  // age missing: a PATH holding only the tools the script uses, none of them age
  const bin = path.join(T, 'bin'); mkdirSync(bin)
  for (const tool of ['date', 'uname', 'stat', 'ls', 'rm', 'printf', 'read']) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim()
    if (found && path.basename(found) === tool) symlinkSync(found, path.join(bin, tool))
  }
  placeKeys(); r = run('n', {}, bin); assert.equal(r.status, 2); assert.match(r.stderr, /age is not installed/)
  assert.ok(!existsSync(report))

  // 2. good keys and the synthetic copy: PASS, exit 0, the report written; answering n keeps the keys
  placeKeys(); r = run('n')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^PASS$/m)
  assert.match(r.stdout, /^ok\s+fetch off-host copy$/m); assert.match(r.stdout, /^ok\s+decrypt with the data identity$/m)
  const rep = JSON.parse(reportText())
  assert.equal(rep.ok, true); assert.equal(rep.mode, 'keys')
  assert.deepEqual(Object.entries(rep.checks).filter(([, v]) => v !== true), [], 'every check passed')
  assert.ok(rep.steps.length >= 4 && rep.steps.every(s => s.ok === true))
  assert.ok(existsSync(path.join(keys, 'data-identity.txt')) && existsSync(path.join(keys, 'config-identity.txt')) && existsSync(path.join(keys, 'master.key')), 'answering n keeps the keys')
  assert.match(r.stdout, /Key files kept in/)

  // 3. the config identity swapped for a wrong one: the drill fails at the secrets step, named, exit 1
  placeKeys(); writeFileSync(path.join(keys, 'config-identity.txt'), wrong.text, { mode: 0o600 }); chmodSync(path.join(keys, 'config-identity.txt'), 0o600)
  r = run('n')
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^FAILED at secrets and config with the config identity\./m)
  assert.ok(!/^PASS$/m.test(r.stdout))
  assert.equal(JSON.parse(reportText()).ok, false)

  // 4. the delete offer: y removes the three key files and nothing else
  placeKeys(); r = run('y')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /Deleted the three key files/)
  for (const f of ['data-identity.txt', 'config-identity.txt', 'master.key']) assert.ok(!existsSync(path.join(keys, f)), `${f} deleted`)
  assert.ok(existsSync(report) && existsSync(offhost), 'the report and the copy stay')
  assert.ok(logsOf().length >= 2 && logsOf().every(Boolean), 'each run keeps its log')

  // 5. no key or secret value in any output, log or report
  const all = [...seen, ...logsOf(), reportText()].join('\n')
  for (const s of [fx.key, data.text, cfg.text, wrong.text, 'AGE-SECRET-KEY-', Buffer.from(fx.key, 'base64').toString('hex'), 'sk_test_synthetic']) {
    assert.ok(!all.includes(s.trim()), 'no key or secret value printed')
  }
  console.log('ok   key-recovery drill script: refusals named, PASS on good keys, failed step named, delete offer honoured, no key printed')
} finally { rmSync(T, { recursive: true, force: true }) }
