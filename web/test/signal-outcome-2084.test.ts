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
    note: `“${wording}”: the search model receives this wording as written if the search runs. It could not be turned into a condition dazl checks, so no lead is counted as proven by it; reword it to have it checked`,
  })
  assert.equal(signalReadings('Independent firms', icp)[0].path, 'unread')
})
