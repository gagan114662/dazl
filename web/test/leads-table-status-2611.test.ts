import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const read = JSON.parse(execFileSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/app-tsx-loader.mjs', './test/helpers/leads-table-status-2611.mts'], { cwd: fileURLToPath(new URL('../', import.meta.url)), encoding: 'utf8' }))
const statusOf = (html: string, id: string) => {
  const row = html.match(new RegExp(`<tr[^>]*data-lead-id="${id}"[\\s\\S]*?</tr>`))?.[0]
  assert.ok(row, `a row for ${id}`)
  return [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].at(-1)![1].replace(/<[^>]+>/g, '').replace(/&#x27;/g, "'")
}

// #2611: in the owner's staging searches, writing a message made the lead's row read Approved. Only an email approved in
// Outreach reads Approved; a lead with only a draft reads Draft written.
test('#2611 the Status column: a draft reads Draft written, an approved email reads Approved, neither reads as a decision', () => {
  assert.equal(statusOf(read, 'a'.repeat(24)), 'Draft written')
  assert.equal(statusOf(read, 'b'.repeat(24)), 'Approved')
  assert.doesNotMatch(statusOf(read, 'c'.repeat(24)), /Approved|Draft written|couldn.t load/)
})
