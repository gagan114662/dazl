import { test } from 'node:test'
import assert from 'node:assert/strict'
import { signalReadings } from '../lib/scan/targeting.ts'
import { reviewedSignalOutcome } from '../lib/scan/signal-wordings.ts'

test('#2084: a separately reviewed signal is not described as an unsearched request', () => {
  const wording = 'Eröffnet einen neuen Standort'
  const readings = signalReadings('Independent firms', JSON.stringify({ signals: [wording] }))
  const [shown] = reviewedSignalOutcome(readings, true)
  assert.equal(shown.text, wording)
  assert.equal(shown.path, 'unread')
  assert.equal(shown.note, `“${wording}”: this wording was not turned into a condition dazl independently checks. Review it against the search results.`)
  assert.deepEqual(reviewedSignalOutcome(readings, false), readings)
})
