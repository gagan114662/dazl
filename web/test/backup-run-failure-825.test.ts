// #825: the scheduled producer and checker with only disposable SQLite data and a local alert recorder.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const web = fileURLToPath(new URL('../', import.meta.url))
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'backup-run-825-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const dir = join(home, 'backups'), db = join(home, 'source.db'), cmd = join(home, 'capture.sh')
  const sqlite = new Database(db)
  try { sqlite.exec('CREATE TABLE sample (id INTEGER PRIMARY KEY); INSERT INTO sample VALUES (1)') }
  finally { sqlite.close() }
  writeFileSync(cmd, `#!/bin/sh
printf '%s\\n' "$1" >> "$HOME/alerts.jsonl"
`, { mode: 0o700 })
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), HOME: home, TMPDIR: home }
  const producer = (settings: Record<string, string> = {}) => spawnSync('bash', [join(web, '../ops/backup/run-backup.sh')], {
    cwd: web, encoding: 'utf8', timeout: 20_000, env: { ...env, DB_PATH: db, BACKUP_DIR: dir, WEB_DIR: web, ...settings },
  })
  const check = (expected: number) => {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/backup/backup-check.mts',
      '--dir', dir, '--max-age-s', '7200', '--drill-max-age-s', '7200'], {
      cwd: web, encoding: 'utf8', timeout: 20_000, env: { ...env, BACKUP_ALERT_CMD: cmd, BACKUP_MIN_FREE_MB: '0', BACKUP_MIN_DAYS_LEFT: '0' },
    })
    assert.equal(run.status, expected, run.stdout + run.stderr)
    return JSON.parse(run.stdout) as { ok: boolean; drill_ok: boolean; problems: string[] }
  }
  const log = join(home, 'alerts.jsonl')
  const alerts = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line =>
    JSON.parse(line) as { type: string; problems: string[] }) : []
  const good = () => {
    const run = producer()
    assert.equal(run.status, 0, run.stderr)
    assert.equal(check(0).ok, true)
  }
  good()
  assert.deepEqual(alerts(), [])
  return { home, dir, producer, check, alerts, good }
}

test('#825 a failed snapshot alerts despite a fresh backup and passing drill, throttles, and clears on success', t => {
  const { home, dir, producer, check, alerts, good } = fixture(t)
  const report = join(dir, 'drill-report.json'), prior = readFileSync(report, 'utf8')
  const missing = { DB_PATH: join(home, 'unavailable-private-source.db') }
  assert.equal(producer(missing).status, 2)
  assert.equal(readFileSync(report, 'utf8'), prior, 'failure must preserve the last real drill report')
  const result = check(1)
  assert.equal(result.drill_ok, true)
  assert.deepEqual(result.problems, ['last backup run FAILED (create-backup)'])
  assert.deepEqual(alerts(), [result], 'the checker actually delivered its alert')
  assert.ok(!JSON.stringify(alerts()).includes(home))
  assert.ok(!JSON.stringify(alerts()).includes('unavailable-private-source'))
  check(1)
  assert.equal(alerts().length, 1, 'the identical delivered failure is throttled')
  good()
  assert.equal(producer(missing).status, 2)
  check(1)
  assert.equal(alerts().length, 2, 'a healthy check clears the old delivery receipt')
})

test('#825 failed setup, drill reporting, off-host copy and retention remain visible until a full successful run', t => {
  const { home, producer, check, alerts, good } = fixture(t)
  for (const [stage, settings] of [
    ['setup', { WEB_DIR: join(home, 'missing-web') }],
    ['restore-drill', { DRILL_REPORT: join(home, 'source.db', 'report.json') }],
    ['offhost-copy', { OFFHOST_DEST: home, OFFHOST_AGE_RECIPIENTS: join(home, 'missing-public-key') }],
    ['retention', { BACKUP_RETENTION: '1', RETAIN_LOCAL: '0' }],
  ] as const) {
    const failed = producer(settings)
    assert.ok(failed.status === 1 || failed.status === 2, failed.stderr)
    const result = check(1)
    assert.deepEqual(result.problems, ['last backup run FAILED (' + stage + ')'])
    assert.deepEqual(alerts().at(-1), result)
  }
  assert.equal(alerts().length, 4)
  good()
  assert.equal(alerts().length, 4)
})

test('#825 the legacy age alert still fires independently and unreadable failure state never leaks its contents', t => {
  const { dir, check, alerts, good } = fixture(t)
  const sidecar = join(dir, readdirSync(dir).find(name => name.endsWith('.db.json'))!)
  const old = { ...JSON.parse(readFileSync(sidecar, 'utf8')), createdAt: new Date(Date.now() - 7300_000).toISOString() }
  writeFileSync(sidecar, JSON.stringify(old))
  assert.match(check(1).problems[0], /^newest backup is \d+s old \(limit 7200s\)$/)
  assert.equal(alerts().length, 1)
  good()
  writeFileSync(join(dir, '.backup-run-failed'), 'arbitrary-private-path')
  assert.deepEqual(check(1).problems, ['last backup run status unreadable'])
  assert.equal(alerts().length, 2)
  assert.ok(!JSON.stringify(alerts()).includes('arbitrary-private-path'))
  good()
})
