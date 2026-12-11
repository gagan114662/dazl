import test from 'node:test'
import assert from 'node:assert/strict'
import { plainResearchText } from '../app/app/leads/plain-research-text.ts'
test('customer reasons preserve readable prose, not payloads or internal codes', () => {
  assert.equal(plainResearchText('They opened another office.'), 'They opened another office.')
  for (const value of [null, '', '{"fit":4}', '["match"]', 'source_owner_unknown', '{broken', '"{\"fit\":4}"', 'Details: {"fit":4}']) assert.equal(plainResearchText(value), null, String(value))
})
