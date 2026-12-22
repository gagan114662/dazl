import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('issue 2406: the leads table separates a source address from the buyer contact', () => {
  const html = execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/app-tsx-loader.mjs', './test/helpers/render-quote-table.mts'], { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8' })
  assert.match(html, /Alex Morgan/)
  assert.match(html, /To connect with the Human Resources Manager about potential opportunities with Example Practice, please email \[email in source\]\. Buyer: alex\.morgan@example\.test\./)
  assert.doesNotMatch(html, /Jordan\.Lee@example\.test/)
  assert.match(html, /Published email.*alex\.morgan@example\.test/)
})
