import { test } from 'node:test'
import assert from 'node:assert/strict'
import { placeAgreement } from '../lib/scan/place-agreement.ts'

test('#1435: Census place data keeps a city from conflicting with its own state', () => {
  // US Census Vintage 2022 incorporated-place estimates, recorded in us-city-ranks.ts.
  assert.equal(placeAgreement('Dallas', ['Texas']), 'unconfirmed')
  assert.equal(placeAgreement('Boston', ['Massachusetts']), 'unconfirmed')
  assert.equal(placeAgreement('Dallas', ['California']), 'mismatch')
})
