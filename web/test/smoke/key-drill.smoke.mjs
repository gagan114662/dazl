// Key-recovery drill script (issue #696; scripts/backup/run-key-drill.sh), end to end on synthetic data with throwaway
// keys, as release-gate runs it. A production-shaped backup (test/helpers/recovery-fixture.mts) is copied off-host by the
// shipped ops/backup/offhost-copy.sh and the secrets/config by scripts/backup/config-backup.mts; the three keys are then
// placed in a scratch drill folder exactly as the captain's are (a git checkout at the pinned commit, a mode 700 keys
// folder, mode 600 key files), and the script runs. Each case asserts its own artifacts: the exit status, the printed
// verdict, the report it wrote (or that none was written), the failed step it names, the delete prompt's effect, the
// log's mode, and that no key or secret value reached any output, log or report.
// Wrappers stand in for the Node binary only where a case must make the drill misbehave (exit non-zero, write nothing,
// get interrupted, leave the keys folder unwritable); every other step is the real drill. NOT part of `npm test`; with
// age installed: npm run test:smoke:key-drill
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { root, notRun } from './harness.mjs'

if (spawnSync('age', ['--version']).status !== 0) notRun('age is not installed (apt install age)')
const nodeMajor = spawnSync(process.execPath, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8' }).stdout.trim()
if (nodeMajor !== '22') notRun(`the drill runs on Node 22 (this smoke runs on ${nodeMajor})`)
const { fixtureBackup } = await import('../helpers/recovery-fixture.mts')
const script = path.join(root, 'scripts/backup/run-key-drill.sh')
const REAL = process.execPath
const T = mkdtempSync(path.join(tmpdir(), 'dazl-key-drill-smoke-'))
const seen = [] // every stdout, stderr, log and report text the script or drill wrote, for the no-key check

// runs the script with the given environment; resolves with exit status (or signal), stdout and stderr
const run = ({ answer = '', env = {}, pathValue = process.env.PATH, home }) => new Promise(resolve => {
  const child = spawn('/bin/bash', [script], { env: { PATH: pathValue, HOME: process.env.HOME, DAZL_NODE: REAL, DAZL_KEYDRILL_HOME: home, ...env }, detached: true })
  let stdout = '', stderr = ''
  child.stdout.on('data', d => { stdout += d })
  child.stderr.on('data', d => { stderr += d })
  child.on('close', (status, signal) => { seen.push(stdout, stderr); resolve({ status, signal, stdout, stderr }) })
  child.stdin.end(answer + '\n')
})
// a stand-in Node that answers -p and -e as the real one does, and otherwise runs the real drill then does `body`
const wrapper = (name, body) => {
  const p = path.join(T, name)
  writeFileSync(p, `#!/bin/sh\nREAL='${REAL}'\ncase "$1" in -p|-e) exec "$REAL" "$@";; esac\n${body}\n`)
  chmodSync(p, 0o755)
  return p
}
const argOf = (flag) => `W=""; K=""; prev=""; for a in "$@"; do case "$prev" in ${flag}) W="$a";; esac; prev="$a"; done`

const fx = await fixtureBackup(path.join(T, 'old-host'))
const pair = name => {
  const id = path.join(T, `${name}-identity.txt`), pub = path.join(T, `${name}-recipients.txt`)
  assert.equal(spawnSync('age-keygen', ['-o', id]).status, 0); chmodSync(id, 0o600)
  writeFileSync(pub, readFileSync(id, 'utf8').match(/public key: (age1\S+)/)[1] + '\n')
  return { id, pub, text: readFileSync(id, 'utf8') }
}
const data = pair('data'), cfg = pair('config'), wrong = pair('wrong')
try {
  // the drill folder: a git checkout pinned at one commit, web/ linked to this checkout, offhost/ holding the copies
  const home = path.join(T, 'drill'); mkdirSync(home)
  symlinkSync(root, path.join(home, 'web'))
  const git = a => spawnSync('git', ['-C', home, '-c', 'user.name=smoke', '-c', 'user.email=smoke@localhost', ...a], { encoding: 'utf8' })
  assert.equal(git(['init', '-q']).status, 0); assert.equal(git(['commit', '-q', '--allow-empty', '-m', 'pinned']).status, 0)
  const pinned = git(['rev-parse', 'HEAD']).stdout.trim()
  writeFileSync(path.join(home, 'pinned-commit'), pinned + '\n')
  const offhost = path.join(home, 'offhost'); mkdirSync(offhost)
  const ledger = path.join(T, 'tombstones.jsonl'); writeFileSync(ledger, '')
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, OFFHOST_AGE_RECIPIENTS: data.pub, OFFHOST_DEST: offhost, DAZL_TOMBSTONE_LEDGER: ledger }
  const copy = spawnSync('bash', [path.join(root, '../ops/backup/offhost-copy.sh'), fx.backup], { encoding: 'utf8', env })
  assert.equal(copy.status, 0, copy.stdout + copy.stderr)
  const etc = path.join(T, 'etc'); mkdirSync(etc)
  writeFileSync(path.join(etc, 'env'), `NODE_ENV=production\nDAZL_MASTER_KEY=${fx.key}\nSTRIPE_SECRET_KEY=sk_test_synthetic\n`)
  writeFileSync(path.join(etc, 'Caddyfile'), 'dazl.ai {\n  reverse_proxy 127.0.0.1:3100\n}\n')
  const cb = spawnSync(REAL, ['--experimental-strip-types', '--no-warnings', 'scripts/backup/config-backup.mts'], { cwd: root, encoding: 'utf8', env: { ...env, CONFIG_FILES: `${etc}/env ${etc}/Caddyfile`, CONFIG_AGE_RECIPIENTS: cfg.pub } })
  assert.equal(cb.status, 0, cb.stdout + cb.stderr)
  rmSync(path.join(T, 'old-host', 'live'), { recursive: true, force: true }); rmSync(path.join(T, 'old-host', 'backups'), { recursive: true, force: true })

  const keys = path.join(home, 'keys'), report = path.join(home, 'key-drill-report.json')
  const placeKeys = () => {
    rmSync(keys, { recursive: true, force: true }); mkdirSync(keys, { mode: 0o700 }); chmodSync(keys, 0o700)
    for (const [f, text] of [['data-identity.txt', data.text], ['config-identity.txt', cfg.text], ['master.key', fx.key + '\n']]) {
      writeFileSync(path.join(keys, f), text, { mode: 0o600 }); chmodSync(path.join(keys, f), 0o600)
    }
  }
  const workDirs = () => readdirSync(home).filter(f => f.startsWith('work-'))
  const logs = () => readdirSync(home).filter(f => /^key-drill-.*\.log$/.test(f)).map(f => path.join(home, f))
  const reportJson = () => JSON.parse(readFileSync(report, 'utf8'))
  const refused = async (why, opts, reason) => {
    const r = await run({ home, ...opts })
    assert.equal(r.status, 2, `${why}: ${r.stdout}${r.stderr}`)
    assert.match(r.stderr, reason, why)
    assert.ok(!existsSync(report), `${why}: no report`)
    assert.equal(workDirs().length, 0, `${why}: no work folder`)
    assert.ok(!/PASS/.test(r.stdout), why)
  }

  // 1. refusals: each names the problem, exits 2, and writes no report and no work folder
  placeKeys(); chmodSync(path.join(keys, 'master.key'), 0o644)
  await refused('master key mode', {}, /master\.key must be mode 600/)
  placeKeys(); rmSync(path.join(keys, 'config-identity.txt'))
  await refused('missing config identity', {}, /config-identity\.txt is missing/)
  placeKeys(); chmodSync(keys, 0o755)
  await refused('keys folder mode', {}, /keys folder must be mode 700/)
  placeKeys()
  await refused('node path', { env: { DAZL_NODE: path.join(T, 'missing-node') } }, /DAZL_NODE is not an executable/)
  const fakeNode = path.join(T, 'node20'); writeFileSync(fakeNode, '#!/bin/sh\necho 20\n'); chmodSync(fakeNode, 0o755)
  await refused('node 20', { env: { DAZL_NODE: fakeNode } }, /DAZL_NODE must be Node 22 \(found major 20\)/)
  const bin = path.join(T, 'bin'); mkdirSync(bin)
  for (const tool of ['date', 'uname', 'stat', 'ls', 'rm', 'printf', 'read', 'tr', 'rev-parse']) {
    const found = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim()
    if (found && path.basename(found) === tool) symlinkSync(found, path.join(bin, tool))
  }
  placeKeys()
  await refused('age missing', { pathValue: bin }, /age is not installed/)
  placeKeys()
  writeFileSync(path.join(home, 'pinned-commit'), '0'.repeat(40) + '\n')
  await refused('pin mismatch', {}, /not the pinned commit/)
  writeFileSync(path.join(home, 'pinned-commit'), pinned + '\n')

  // 2. good keys and the synthetic copy: PASS from a fresh report of this run; answering n keeps the keys
  placeKeys()
  let r = await run({ home, answer: 'n' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /^PASS$/m)
  assert.match(r.stdout, /^ok\s+fetch off-host copy$/m); assert.match(r.stdout, /^ok\s+decrypt with the data identity$/m)
  assert.match(r.stdout, /Delete the three key files from .* now\? \[y\/N\] /)
  assert.match(r.stdout, /Key files kept in/)
  const good = reportJson()
  assert.equal(good.ok, true); assert.equal(good.mode, 'keys')
  assert.ok(Date.parse(good.started_at) >= Date.now() - 600_000, 'the report is from this run')
  assert.deepEqual(Object.entries(good.checks).filter(([, v]) => v !== true), [], 'every check passed')
  assert.ok(good.steps.length >= 4 && good.steps.every(s => s.ok === true))
  for (const f of ['data-identity.txt', 'config-identity.txt', 'master.key']) assert.ok(existsSync(path.join(keys, f)), `${f} kept on n`)
  assert.equal(workDirs().length, 0, 'the drill work folder is removed after a run')

  // 3. the config identity swapped for a wrong one: the failed step is named in the verdict and the report, exit 1
  placeKeys(); writeFileSync(path.join(keys, 'config-identity.txt'), wrong.text, { mode: 0o600 }); chmodSync(path.join(keys, 'config-identity.txt'), 0o600)
  r = await run({ home, answer: 'n' })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^FAILED at secrets and config with the config identity\. Log: /m)
  assert.ok(!/^PASS$/m.test(r.stdout))
  const failed = reportJson()
  assert.equal(failed.ok, false)
  assert.equal(failed.steps.find(s => s.ok !== true).step, 'secrets and config with the config identity', 'the report names the same step')

  // 4. the drill exits non-zero although good keys and a passing report were written: no PASS
  placeKeys()
  r = await run({ home, answer: 'n', env: { DAZL_NODE: wrapper('exit3.sh', `"$REAL" "$@" >/dev/null 2>&1; exit 3`) } })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^FAILED at the drill exited 3\. Log: /m)
  assert.ok(!/^PASS$/m.test(r.stdout), 'a non-zero drill is never a PASS')

  // 5. a stale report from an earlier run and a drill that writes nothing: no PASS, the stale report is gone
  writeFileSync(report, JSON.stringify({ ok: true, mode: 'keys', started_at: '2026-01-01T00:00:00.000Z', steps: [{ step: 'old', ok: true }], checks: {} }))
  placeKeys()
  r = await run({ home, answer: 'n', env: { DAZL_NODE: wrapper('silent.sh', 'exit 0') } })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /^FAILED: the drill wrote no report \(exit 0\)\. Log: /m)
  assert.ok(!/^PASS$/m.test(r.stdout)); assert.ok(!existsSync(report), 'the stale report was removed before the run')

  // 6. interruption: the drill's work folder (decrypted copy and recovered key) is removed when the run is interrupted
  placeKeys()
  r = await run({ home, answer: 'n', env: { DAZL_NODE: wrapper('interrupt.sh', `${argOf('--work-dir')}\nmkdir -p "$W/fetched" && printf 'decrypted\\n' > "$W/backup.db"\nkill -INT 0\nsleep 30`) } })
  assert.ok(r.status === 130 || r.signal === 'SIGINT', `interrupted: ${r.status} ${r.signal}`)
  assert.equal(workDirs().length, 0, 'the interrupted work folder is removed')

  // 7. the delete offer: a key file that cannot be removed is reported as still present, not as deleted; then y removes all
  placeKeys()
  r = await run({ home, answer: 'y', env: { DAZL_NODE: wrapper('readonly.sh', `K=""; prev=""; for a in "$@"; do if [ "$prev" = --identity ]; then K="$a"; fi; prev="$a"; done
"$REAL" "$@"; rc=$?; chmod 500 "$(dirname "$K")"; exit $rc`) } })
  assert.equal(r.status, 1, r.stdout + r.stderr)
  assert.match(r.stdout, /Could not delete data-identity\.txt/)
  assert.ok(!/Deleted the three key files/.test(r.stdout), 'no false removal claim')
  assert.ok(existsSync(path.join(keys, 'data-identity.txt')))
  chmodSync(keys, 0o700)
  placeKeys()
  r = await run({ home, answer: 'y' })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /Deleted the three key files/)
  for (const f of ['data-identity.txt', 'config-identity.txt', 'master.key']) assert.ok(!existsSync(path.join(keys, f)), `${f} deleted on y`)
  assert.ok(existsSync(report) && existsSync(offhost), 'the report and the copy stay')

  // 8. every run's log is private (mode 600), and no key or secret value appears in any output, log or report
  const logFiles = logs()
  assert.equal(logFiles.length, 7, 'each run that reached the drill keeps its own log')
  for (const f of logFiles) assert.equal((statSync(f).mode & 0o777).toString(8), '600', f)
  const all = [...seen, ...logFiles.map(f => readFileSync(f, 'utf8')), readFileSync(report, 'utf8')].join('\n')
  for (const s of [fx.key, data.text, cfg.text, wrong.text, 'AGE-SECRET-KEY-', Buffer.from(fx.key, 'base64').toString('hex'), 'sk_test_synthetic']) {
    assert.ok(!all.includes(s.trim()), 'no key or secret value printed')
  }
  console.log('ok   key-recovery drill script: refusals named, PASS only on a fresh passing report, failed step named, non-zero drill never PASS, stale report and silent drill refused, interrupted work removed, honest delete offer, private logs, no key printed')
} finally { rmSync(T, { recursive: true, force: true }) }
