import test from 'node:test'
import assert from 'node:assert/strict'
import { sourceQuoteDisplay } from '../app/app/leads/source-quote-display.ts'
import { plainResearchText } from '../app/app/leads/plain-research-text.ts'

test('issue 2406: a source address cannot be mistaken for the named buyer’s contact', () => {
  const quote = 'For opportunities, email Jordan Lee at jordan.lee@example.test.'
  assert.equal(sourceQuoteDisplay(quote), 'For opportunities, email Jordan Lee at [email in source].')
  assert.equal(plainResearchText(quote), 'For opportunities, email Jordan Lee at [email in source].')
  assert.equal(sourceQuoteDisplay('A new office opened.'), 'A new office opened.')
  assert.equal(sourceQuoteDisplay('Write to a@example.test or B+jobs@example.test!'), 'Write to [email in source] or [email in source]!')
})
