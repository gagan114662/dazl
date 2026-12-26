import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const read = JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/app-tsx-loader.mjs', './test/helpers/shared-inbox-ready-2704.mts'], { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8' })) as Record<'owner' | 'ownerRow' | 'nobody' | 'ownAddress', string>

// Owner, 2026-12-25: "info kinds of emails dont count as leads". A small business that names its owner and prints only a shared
// inbox gets no Ready pill; the Leads table says what it is missing. Only the owner's own address makes it Ready.
test('a lead whose only address is the shared inbox beside its named owner gets no Ready pill and says it has no confirmed work email', () => {
  assert.equal(read.owner, '', 'not Ready, so the card shows no pill')
  assert.equal(read.ownerRow, 'No confirmed work email')
  assert.equal(read.nobody, '', 'with nobody named the inbox is not Ready, so there is no pill')
  assert.match(read.ownAddress, /^HOT · /)
  assert.doesNotMatch(read.ownAddress, /shared inbox/, 'the owner\'s own address is not called a shared inbox')
})
