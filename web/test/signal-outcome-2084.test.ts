import { test } from 'node:test'
import assert from 'node:assert/strict'
import { signalReadings } from '../lib/scan/targeting.ts'

test('#2084: a separately reviewed signal records the search-model path', () => {
  const wording = 'Eröffnet einen neuen Standort'
  const icp = JSON.stringify({ signals: [wording] })
  const [reviewed] = signalReadings('Independent firms', icp, [wording])
  assert.deepEqual(reviewed, {
    text: wording,
    path: 'search_model',
    negated: null,
    note: `“${wording}”: dazl searched for this as you wrote it, but couldn't turn it into something it can check on each lead. Try rewording it.`,
  })
  assert.equal(signalReadings('Independent firms', icp)[0].path, 'unread')
})
