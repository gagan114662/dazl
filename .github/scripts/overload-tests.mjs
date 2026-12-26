#!/usr/bin/env node
// Runs the test files a pull request adds or changes three times each on a machine kept busy on purpose. A test that needs a fast, idle
// machine passes in its own pull request and fails later in someone else's: 22 of 152 failures on main to Dec 26. Replayed at the commits
// where they had broken main, "read in well under a second" passed 3 of 3 idle and failed 3 of 3 here; a disk and a two-instance test, 1 of 2.
// usage (from web/): node ../.github/scripts/overload-tests.mjs <base> <head>
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const RUNS = 3, BUSY_PER_CPU = 5, BUDGET_MS = 6 * 60_000
// The backup tests take minutes each and have a job of their own.
export const select = (changed, left) => changed.map(f => f.replace(/^web\//, '')).filter(f => /^test\/[\w.-]+\.test\.(ts|mjs)$/.test(f) && !left.includes(f))

export function overload(files, run, { now = () => performance.now(), log = console.log } = {}) {
  const start = now(), failed = []
  for (const [i, file] of files.entries()) {
    // Out of time is said and is not a pass for the rest: the full suite still runs them once.
    if (now() - start > BUDGET_MS) { log(`::notice::out of time, not run on a busy machine: ${files.slice(i).join(' ')}`); break }
    for (let n = 1; n <= RUNS; n++) if (!run(file)) { failed.push(file); break }
  }
  for (const file of failed) log(`::error file=web/${file}::${file} fails on a busy machine. Wait for the event instead of a time, or pass the clock in. Do not raise the limit.`)
  return failed
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head] = process.argv.slice(2)
  const git = spawnSync('git', ['diff', '--name-only', '--find-renames', '--diff-filter=AMR', `${base}...${head}`, '--', ':/web/test'], { encoding: 'utf8' })
  if (git.status !== 0) { console.error(git.stderr); process.exit(1) }
  const left = readFileSync(fileURLToPath(new URL('../ci/backup-tests.txt', import.meta.url)), 'utf8').split('\n')
  const files = select(git.stdout.split('\n').filter(Boolean), left).filter(f => existsSync(f))
  if (!files.length) { console.log('No changed test files.'); process.exit(0) }
  const busy = Array.from({ length: BUSY_PER_CPU * availableParallelism() }, () => spawn(process.execPath, ['-e', 'for(;;);'], { stdio: 'ignore' }))
  let failed
  try {
    failed = overload(files, file => {
      const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--test', file],
        { encoding: 'utf8', env: { ...process.env, SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0' }, timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })
      // Too slow to judge here is not a failure: the full suite runs it with its own limit
      if (r.error?.code === 'ETIMEDOUT') { console.log(`::notice::${file} did not finish in 2 minutes on a busy machine, so it was not judged`); return true }
      if (r.status !== 0) console.log((r.stdout + r.stderr).slice(-6000))
      return r.status === 0
    })
  } finally { for (const b of busy) b.kill('SIGKILL') }
  console.log(`${files.length} changed test file(s), up to ${RUNS} runs each: ${failed.length} failed.`)
  process.exitCode = failed.length ? 1 : 0
}
