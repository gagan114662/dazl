#!/usr/bin/env node
// Splits the web test files across web-ci's shards by measured seconds (.github/ci/test-seconds.json), not by name.
// usage: node .github/scripts/shard-tests.mjs <sqlite|postgres> <shard 1..count> <count> <file>...   prints that shard's files, one per line
// The backup tests (.github/ci/backup-tests.txt) are not in any shard: their own job runs them. Every other file lands in
// exactly one shard. Longest files go first, each to the shard with the least time so far, ties by name, so the same list
// and table always give the same split. A file missing from the table counts as the median, so a new file never lands
// on a shard by luck of its name alone; re-measure with measure-test-seconds.mjs when the table drifts.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))

export const backupTests = () => readFileSync(path.join(repo, '.github/ci/backup-tests.txt'), 'utf8').split('\n').filter(Boolean)
export const secondsTable = suite => JSON.parse(readFileSync(path.join(repo, '.github/ci/test-seconds.json'), 'utf8'))[suite] ?? {}

export function partition(files, seconds, count, exclude = []) {
  const skip = new Set(exclude)
  const mine = [...new Set(files)].filter(f => !skip.has(f)).sort()
  const known = Object.values(seconds).sort((a, b) => a - b)
  const median = known.length ? known[Math.floor(known.length / 2)] : 1
  const cost = f => seconds[f] ?? median
  const shards = Array.from({ length: count }, () => ({ files: [], total: 0 }))
  for (const f of [...mine].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : 1))) {
    const s = shards.reduce((best, c) => (c.total < best.total ? c : best))
    s.files.push(f); s.total += cost(f)
  }
  return shards.map(s => ({ files: s.files.sort(), total: s.total }))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [suite, shard, count, ...files] = process.argv.slice(2)
  const n = Number(count), i = Number(shard)
  if (!['sqlite', 'postgres'].includes(suite) || !Number.isInteger(n) || n < 1 || !Number.isInteger(i) || i < 1 || i > n || !files.length) {
    console.error('usage: shard-tests.mjs <sqlite|postgres> <shard> <count> <file>...'); process.exit(2)
  }
  // no trailing blank line: an empty shard must print nothing, or the workflow would run a file named ''
  process.stdout.write(partition(files, secondsTable(suite), n, backupTests())[i - 1].files.map(f => f + '\n').join(''))
}
