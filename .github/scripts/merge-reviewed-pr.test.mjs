import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { mergeReviewedPull } from './merge-reviewed-pr.mjs'

const digest = value => createHash('sha1').update(value).digest('hex')
const head = digest('current pull request head')
const oldHead = digest('previous pull request head')
const merged = digest('merge commit')
const repo = 'example/release'
const number = '42'
const path = `repos/${repo}/pulls/${number}`
const author = { id: 1, type: 'User' }
const approval = { user: { id: 2, type: 'User' }, author_association: 'MEMBER', state: 'APPROVED', commit_id: head }

function replay({ reviews = [], checks = [{ bucket: 'pass' }], commits = [{ sha: head, author }], pull = {} } = {}) {
  const writes = []
  const github = (...args) => {
    if (args[0] === 'pr') return checks
    switch (args.at(-1)) {
      case path:
        return { state: 'open', draft: false, base: { ref: 'main' }, head: { sha: head }, user: author, auto_merge: null, mergeable_state: 'clean', mergeable: true, ...pull }
      case `${path}/commits`:
        return [commits]
      case `${path}/reviews`:
        return reviews.map(review => [review])
      default:
        writes.push(args)
        return { merged: true, sha: merged }
    }
  }
  return { writes, run: () => mergeReviewedPull(repo, number, head, github) }
}

// The #2742 repair must not convert a green check into permission to merge.
for (const [label, reviews] of Object.entries({
  'no review': [],
  'a comment instead of approval': [{ ...approval, state: 'COMMENTED' }],
  'approval of the previous head': [{ ...approval, commit_id: oldHead }],
  'approval from a commit author': [approval],
  'a dismissed approval': [approval, { ...approval, state: 'DISMISSED' }],
  'approval with unresolved changes from another reviewer': [approval, { ...approval, user: { id: 3, type: 'User' }, state: 'CHANGES_REQUESTED' }],
})) {
  test(`a green head with ${label} never sends a merge request`, () => {
    const commits = label === 'approval from a commit author' ? [{ sha: head, author: approval.user }] : undefined
    const { run, writes } = replay({ reviews, commits })
    assert.throws(run, /No current independent approval/)
    assert.deepEqual(writes, [])
  })
}

test('current independent approval does not merge a head with pending checks', () => {
  const { run, writes } = replay({ reviews: [approval], checks: [{ bucket: 'pass' }, { bucket: 'pending' }] })
  assert.throws(run, /checks are not green/)
  assert.deepEqual(writes, [])
})

test('the job refuses if the head changed or auto-merge is on', () => {
  for (const pull of [{ head: { sha: oldHead } }, { auto_merge: {} }]) {
    const { run, writes } = replay({ reviews: [approval], pull })
    assert.throws(run, /exact requested head/)
    assert.deepEqual(writes, [])
  }
})

test('current independent approval and green checks send one merge pinned to the approved SHA', () => {
  const { run, writes } = replay({ reviews: [approval, { ...approval, state: 'COMMENTED' }] })
  assert.equal(run(), merged)
  assert.deepEqual(writes, [['api', '--method', 'PUT', `${path}/merge`, '-f', `sha=${head}`, '-f', 'merge_method=merge']])
})
