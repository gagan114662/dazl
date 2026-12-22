// #1711: "Draft editor and approve flow: silent failures". A refusal for an ended session or a view-only role carries
// no code the Outreach page can word, so a review of selected drafts reported it as an unknown outcome. The bodies
// below are the routes' real answers: the 401 was read from https://dazl.ai/api/outreach/<id> signed out; the 403 is
// what lib/workspace-access.ts denied() returns for a role without 'operate'.
import test from 'node:test'
import assert from 'node:assert/strict'
import { reviewDrafts } from '../lib/outreach/review-drafts.ts'

const rows = [
  { id: '6a1f0c2b9d4e8f7a3b5c1d20', draft_revision: 3 },
  { id: '6a1f0c2b9d4e8f7a3b5c1d21', draft_revision: 1 },
  { id: '6a1f0c2b9d4e8f7a3b5c1d22', draft_revision: 2 },
]

test('#1711 a signed-out answer stops the review and is named as signed out', async () => {
  let calls = 0
  const results = await reviewDrafts(rows, 'approve', () => true, async () => {
    calls++
    return Response.json({ error: 'Not signed in' }, { status: 401 })
  })
  assert.equal(calls, 1, 'the same refusal would repeat for every draft, so the rest are not tried')
  assert.deepEqual(results, [{ id: rows[0].id, ok: false, error: 'signed_out' }])
})

test('#1711 a view-only answer stops the review and is named as view-only', async () => {
  let calls = 0
  const results = await reviewDrafts(rows, 'skip', () => true, async () => {
    calls++
    return Response.json({ error: 'forbidden', needs: 'operate' }, { status: 403 })
  })
  assert.equal(calls, 1)
  assert.deepEqual(results, [{ id: rows[0].id, ok: false, error: 'view_only' }])
})

test('#1711 a refusal for one draft keeps its own code and the review goes on', async () => {
  const answers = [
    Response.json({ error: 'not_skippable' }, { status: 409 }),
    Response.json({ ok: true }),
    Response.json({ error: 'draft_changed' }, { status: 409 }),
  ]
  const results = await reviewDrafts(rows, 'skip', () => true, async () => answers.shift()!)
  assert.deepEqual(results, [
    { id: rows[0].id, ok: false, error: 'not_skippable' },
    { id: rows[1].id, ok: true, error: '' },
    { id: rows[2].id, ok: false, error: 'draft_changed' },
  ])
})
