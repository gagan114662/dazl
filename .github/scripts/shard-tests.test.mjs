// The task "make GitHub's checks fast, even and trustworthy": on main every web test file runs exactly once per suite (the backup
// tests in their own job, every other file in one shard), and the shards are an even share of measured time, not of names.
// Real files, real measured table (.github/ci/test-seconds.json).
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { backupTests, partition, secondsTable } from './shard-tests.mjs'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const all = [...readdirSync(path.join(repo, 'web/test')).filter(f => /\.test\.ts$/.test(f)).map(f => `test/${f}`), 'test/crm-webhook-unknown-ui.test.mjs'].sort()
const shards = { sqlite: 4, postgres: 4 }

test('every test file runs exactly once per suite: the backup job or one shard', () => {
  const backup = backupTests()
  assert.ok(backup.length >= 3 && backup.every(f => all.includes(f)), `listed backup tests exist: ${backup}`)
  for (const [suite, n] of Object.entries(shards)) {
    const ran = [...backup, ...partition(all, secondsTable(suite), n, backup).flatMap(s => s.files)].sort()
    assert.deepEqual(ran, all, `${suite}: the files that run are exactly the files there are`)
  }
})

test('a test that needs the trusted release root is in the backup job, where that root is made', () => {
  const needs = all.filter(f => /from '\.\/helpers\/trusted-release-root\.mts'/.test(readFileSync(path.join(repo, 'web', f), 'utf8')))
  for (const f of needs) assert.ok(backupTests().includes(f), `${f} needs DAZL_TEST_TRUSTED_ROOT, which only the backup-tests job sets up`)
})

test('shards are an even share of measured seconds: none is longer than the average plus the longest single file', () => {
  for (const [suite, n] of Object.entries(shards)) {
    const table = secondsTable(suite)
    const parts = partition(all, table, n, backupTests())
    const total = parts.reduce((a, s) => a + s.total, 0)
    const longest = Math.max(...Object.entries(table).filter(([f]) => !backupTests().includes(f)).map(([, s]) => s))
    for (const s of parts) assert.ok(s.total <= total / n + longest, `${suite}: a shard of ${s.total.toFixed(0)} s against an average of ${(total / n).toFixed(0)} s and a longest file of ${longest} s`)
  }
})

test('the split is the same every time, and a file missing from the table is still given to a shard', () => {
  const table = { 'test/a.test.ts': 100, 'test/b.test.ts': 100, 'test/c.test.ts': 1 }
  const files = ['test/c.test.ts', 'test/a.test.ts', 'test/b.test.ts', 'test/new.test.ts']
  const first = partition(files, table, 2), again = partition([...files].reverse(), table, 2)
  assert.deepEqual(first, again)
  assert.deepEqual(first.flatMap(s => s.files).sort(), [...files].sort())
  // the median of 1, 100, 100 is 100: a and b go to different shards, the new file ties and takes the first, c fills the other
  assert.deepEqual(first.map(s => s.files), [['test/a.test.ts', 'test/new.test.ts'], ['test/b.test.ts', 'test/c.test.ts']])
})
