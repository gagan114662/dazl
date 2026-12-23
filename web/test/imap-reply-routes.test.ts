import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('#2122 tick and Check now read replies only from a consented, configured IMAP inbox', () => {
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/imap-reply-routes-loader.mjs', '--test', './test/helpers/imap-reply-routes-runtime.mts',
  ], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { NODE_ENV: 'test', DB_PATH: ':memory:', SITECRAWL_ENABLED: '0', NEWS_SEARCH_ENABLED: '0' },
    encoding: 'utf8', timeout: 60_000,
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^# pass 4$/m)
})
