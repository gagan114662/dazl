#!/usr/bin/env node
// Regenerates .github/ci/test-seconds.json: how long each web test file takes on its own, on SQLite and on Postgres.
// usage (from the repo root, web/ installed): [DAZL_TEST_PG_URL=postgres://...] node .github/scripts/measure-test-seconds.mjs [--jobs N] [--out FILE] [--suite sqlite|postgres]
// Each file runs alone with the same env and net fence as web-ci. shard-tests.mjs splits files by these seconds, so a
// shard is a share of time, not of names. Files that fail are still timed: a failing file's seconds are real seconds.
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const args = process.argv.slice(2)
const opt = (name, d) => { const i = args.indexOf(name); return i < 0 ? d : args[i + 1] }
const jobs = Number(opt('--jobs', 3)), out = opt('--out', path.join(repo, '.github/ci/test-seconds.json'))
const suites = opt('--suite', '') ? [opt('--suite')] : ['sqlite', 'postgres']
const backup = new Set(readFileSync(path.join(repo, '.github/ci/backup-tests.txt'), 'utf8').split('\n').filter(Boolean))
const files = [...readdirSync(path.join(repo, 'web/test')).filter(f => /\.test\.ts$/.test(f) || f === 'crm-webhook-unknown-ui.test.mjs').map(f => `test/${f}`)].sort().filter(f => !backup.has(f))
const result = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : {}
for (const suite of suites) {
  if (suite === 'postgres' && !process.env.DAZL_TEST_PG_URL) throw new Error('postgres needs DAZL_TEST_PG_URL')
  const env = { ...process.env, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0' }
  if (suite === 'postgres') env.DAZL_REQUIRE_PG = '1'; else { delete env.DAZL_TEST_PG_URL; env.DAZL_REQUIRE_AGE = '1' }
  const seconds = {}, queue = [...files]
  const worker = async () => {
    for (let f; (f = queue.shift());) {
      const t0 = process.hrtime.bigint()
      await new Promise(res => spawn('node', ['--experimental-strip-types', '--import', './test/helpers/net-fence.ts', '--test', f], { cwd: path.join(repo, 'web'), env, stdio: 'ignore' }).on('close', res))
      seconds[f] = Math.round(Number(process.hrtime.bigint() - t0) / 1e8) / 10
    }
  }
  await Promise.all(Array.from({ length: jobs }, worker))
  result[suite] = Object.fromEntries(Object.entries(seconds).sort())
  writeFileSync(out, JSON.stringify(result, null, 0).replace(/\},"/g, '},\n"').replace(/,"test\//g, ',\n"test/') + '\n')
  console.error(`${suite}: ${files.length} files, ${Object.values(seconds).reduce((a, b) => a + b, 0).toFixed(0)} s in total`)
}
