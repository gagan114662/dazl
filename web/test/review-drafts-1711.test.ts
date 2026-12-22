import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readBatchReviewState, reviewDrafts } from '../lib/outreach/review-drafts.ts'

const rows = Array.from({ length: 5 }, (_, i) => ({ id: String(i).repeat(24), draft_revision: i }))
test('#1711 five reviewed drafts keep their exact revisions and no action sends', async () => {
  for (const action of ['approve', 'approve_copy', 'skip'] as const) {
    const calls: unknown[] = []
    const results = await reviewDrafts([...rows, rows[2]], action, () => true, async (url, init) => {
      calls.push([url, init?.method, JSON.parse(String(init?.body))])
      return Response.json({ ok: true })
    })
    assert.deepEqual(calls, rows.map(r => ['/api/outreach/' + r.id, 'POST', { action, words_rev: r.draft_revision }]))
    assert.equal(results.filter(r => r.ok).length, 5)
  }
})
test('#1711 stale, missing and unknown outcomes never trigger a retry', async () => {
  let sent = 0
  const results = await reviewDrafts([{ id: 'f'.repeat(24) }, ...rows], 'approve', () => true, async () => {
    sent++
    if (sent === 1) return Response.json({ error: 'draft_changed' }, { status: 409 })
    if (sent === 2) return Response.json({ ok: true })
    throw new Error('response lost')
  })
  assert.deepEqual(results.map(r => r.ok), [false, false, true, false])
  assert.equal(sent, 3)
})
test('#1711 a refresh stops the remaining selections', async () => {
  let active = true
  const results = await reviewDrafts(rows, 'skip', () => active, async () => {
    active = false
    return Response.json({ ok: true })
  })
  assert.equal(results.length, 1)
})

test('#1711 batch review survives an optional settings failure and a superseding message refresh', async () => {
  let releaseFirst: ((response: Response) => void) | undefined
  const delayed = new Promise<Response>(resolve => { releaseFirst = resolve })
  let requests = 0
  const request = async () => ++requests === 1 ? delayed : Response.json({
    sequences: [{ message_id: rows[0].id }], gates: [{ id: 'read_consent', ok: true }],
  })
  let current = 0
  let ready = false
  const load = async () => {
    const generation = ++current
    ready = false
    const state = await readBatchReviewState(request as typeof fetch)
    if (generation === current) ready = state !== null
  }
  const initial = load()
  await new Promise<void>(resolve => setImmediate(resolve))
  await load() // the row refresh supersedes the delayed initialization
  assert.equal(ready, true)
  releaseFirst?.(Response.json({ sequences: [] }))
  await initial
  assert.equal(ready, true, 'the stale initialization cannot hide the controls')

  const ui = readFileSync(new URL('../app/app/outreach/outreach-client.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(ui, /messagesOnly \|\| generation !== reads\.current/)
  assert.match(ui, /setMailboxReady\(j\.mailbox_ready === true\)/)
  assert.match(ui, /const batch = await readBatchReviewState\(\)/)
  assert.match(ui, /reviewSelected\(mailboxReady \? 'approve' : 'approve_copy'\)/)
  assert.doesNotMatch(ui, /setBatchReady\(haveSequences\)/)
})
