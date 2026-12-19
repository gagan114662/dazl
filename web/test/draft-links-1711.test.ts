// #1711, the remainder the verifier reproduced on 2026-12-19: "Specific draft links can lose an old email when 200 more
// recent messages fill the account list. A failed account-wide read can be mistaken for an empty list."
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { requestDraft } from '../lib/outreach/draft-feedback.ts'
import { listUrl } from '../lib/outreach/scan-drafts.ts'
import { draftsEmptyLine } from '../lib/outcomes.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { OutreachError } from '../lib/outreach/service.ts'
import { sendTestToSelf } from '../lib/outreach/test-send.ts'

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8')
const lead = 'a'.repeat(24), id = 'b'.repeat(24), job = 'c'.repeat(24)
const body = (v: unknown, status = 200) => Response.json(v, { status })

test('#1711 old drafts stay reachable through the real GET /api/outreach route', () => {
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', '--test', './test/helpers/draft-links-1711-runtime.mts'],
  { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 90000 })
  assert.equal(result.error, undefined)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})

test('#1711 the Outreach page asks the list for the email and the search its link names, and for nothing malformed', () => {
  assert.equal(listUrl(''), '/api/outreach')
  assert.equal(listUrl(`?message_id=${id}`), `/api/outreach?message_id=${id}`)
  assert.equal(listUrl(`?job_id=${job}&message_id=${id}`), `/api/outreach?job_id=${job}&message_id=${id}`)
  assert.equal(listUrl('?job_id=doesnotexist123&message_id=x%26lead_id%3D1'), '/api/outreach')
  assert.match(read('../app/app/outreach/outreach-client.tsx'), /fetch\(listUrl\(window\.location\.search\)/, 'the page reads the list through it')
})

test('#1711 "A message already exists for this lead" opens that lead\'s draft even when it is older than the newest 200', async () => {
  const urls: string[] = []
  const answer = await requestDraft(lead, false, async (url, opts) => {
    urls.push(`${opts?.method ?? 'GET'} ${String(url)}`)
    return opts?.method === 'POST' ? body({ code: 'already_drafted' }, 409) : body({ messages: [{ id, lead_id: lead, status: 'draft' }] })
  })
  assert.equal(answer.id, id)
  assert.deepEqual(urls, ['POST /api/outreach', `GET /api/outreach?lead_id=${lead}`])
})

test('#1711 "Send a test to myself" finds a draft older than the newest 200 instead of answering not_found', async () => {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  const ins = db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, created_at) VALUES (?, ?, ?, ?, 'Subject', 'A complete saved message with a purpose.', ?, ?)")
  ins.run(id, 'A', lead, 'buyer@company.example', 'draft', 1000)
  for (let i = 0; i < 205; i++) ins.run(String(i).padStart(24, 'd'), 'A', String(i).padStart(24, 'e'), `s${i}@company.example`, 'sent', 2000 + i)
  const code = (tenant: string) => sendTestToSelf(db, tenant, id).then(() => 'sent', e => e instanceof OutreachError ? e.code : String(e))
  // No sender details are saved in this store, so the first refusal after the draft is found is the sender's.
  assert.equal(await code('A'), 'sender_identity_missing')
  assert.equal(await code('B'), 'not_found', 'another workspace still cannot reach it')
  db.close()
})

test('#1711 a failed account-wide read is never worded as "No drafts waiting."', () => {
  assert.deepEqual(draftsEmptyLine(0), { text: 'No drafts waiting.', outreach: false })
  assert.deepEqual(draftsEmptyLine(1), { text: 'No drafts waiting for this search. 1 waiting across all your searches.', outreach: true })
  const failed = draftsEmptyLine('failed')
  assert.match(failed.text, /^No drafts waiting for this search\. .*could not be checked/)
  assert.equal(failed.outreach, true, 'the person is sent to Outreach to look for themselves')
  assert.doesNotMatch(draftsEmptyLine(null).text, /^No drafts waiting\.$/, 'nor while the account-wide count is still loading')
  const page = read('../app/app/outcomes/outcomes-client.tsx')
  assert.match(page, /draftsEmptyLine\(accountWaiting\)/)
  assert.doesNotMatch(page, /'No drafts waiting\.'/, 'the page words it only through draftsEmptyLine')
  assert.match(page, /: 'failed'\)/, 'an unreadable or failed response is kept apart from a count of zero')
})

test('#1711 the one-search filter on Outreach never counts "0 emails" from a list that failed or has not loaded', () => {
  const page = read('../app/app/outreach/outreach-client.tsx')
  assert.match(page, /const scanUnread = !!scan && \(scan\.leadIds === null \|\| \(loaded && loadFailed && msgs\.length === 0\)\)/)
  assert.match(page, /\{scanUnread\s*\? <>Could not load that scan&apos;s emails\. Reload to retry, or <\/>/)
  assert.match(page, /: !loaded \? null\s*: <>Showing the \{shown\.length\} email/)
})
