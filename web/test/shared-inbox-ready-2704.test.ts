import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const read = JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/app-tsx-loader.mjs', './test/helpers/shared-inbox-ready-2704.mts'], { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8' })) as Record<'owner' | 'nobody' | 'ownAddress', string>

// #2704 (lead ruling 2026-12-25): a small business that names its owner and prints only a shared inbox counts as Ready, labelled
// "shared inbox" on the card. The lead card and the Leads table show the same pill.
test('#2704 the Ready pill of a lead reached at the shared inbox beside its named owner says shared inbox', () => {
  assert.match(read.owner, /^HOT · .+ · shared inbox$/)
  assert.equal(read.nobody, '', 'with nobody named the inbox is not Ready, so there is no pill')
  assert.match(read.ownAddress, /^HOT · /)
  assert.doesNotMatch(read.ownAddress, /shared inbox/, 'the owner\'s own address is not called a shared inbox')
})
