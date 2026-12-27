import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('#1181 Home batches holds and caps work for 600 unique leads and 3,000 scans', () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/scan-route-loader.mjs', '--test-reporter=tap', '--test', './test/helpers/home-ready-1181-runtime.mts',
  ], { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 120000 })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  // The wall-clock numbers #1181 asks for, printed so they can be read in the CI runner's log (not asserted: shared workers).
  for (const line of result.stdout.split('\n')) {
    if (/\dms \d+ statements/.test(line)) console.log('1181 timing', line.replace(/^# /, ''))
    if (line.startsWith('# Home website and review: ')) console.log(line.slice(2))
  }
  assert.match(result.stdout, /# pass 8/)
  assert.match(result.stdout, /# fail 0/)
})
