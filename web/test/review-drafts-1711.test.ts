import test from 'node:test'
import assert from 'node:assert/strict'
import { reviewDrafts } from '../lib/outreach/review-drafts.ts'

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
