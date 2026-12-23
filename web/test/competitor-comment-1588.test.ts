import test from 'node:test'
import assert from 'node:assert/strict'
import { engagementComment } from '../lib/linkedin-tasks/limits.ts'

test('#1588 keeps a commenter’s own words as evidence', () => {
  const comment = 'Sample comment written for this test: noisy inputs make results worse, so trimming them helps.'
  assert.equal(engagementComment(comment), comment)
  assert.equal(engagementComment(null), '')
})
