import { test } from 'node:test'
import assert from 'node:assert/strict'
import { previewSignals } from '../lib/signal-preview.ts'

test('an unreadable signal or its negative never looks like a successful reading', () => {
  for (const s of ['Wir stellen SDRs ein', 'Wir stellen keine SDRs ein', 'Nous recrutons des SDR', 'Nous ne recrutons pas de SDR', 'Buscamos SDRs', 'No contratamos SDRs']) {
    assert.match(previewSignals(s)[0].message, /No clear search condition/)
  }
})

test('recognised hiring, negation and original line numbers stay distinct', () => {
  const rows = previewSignals('hiring SDRs\r\n\r\nnot hiring SDRs\nWir stellen SDRs ein')
  assert.deepEqual(rows.map(r => r.line), [1, 3, 4])
  assert.match(rows[0].message, /^hiring SDRs/)
  assert.match(rows[1].message, /^NOT hiring SDRs/)
  assert.doesNotMatch(previewSignals('hiring SDRs or hiring engineers')[0].message, /\bC\d+\b/)
  assert.match(rows[2].message, /Keep any exclusions/)
})

test('no silent clipping or partial preview of an oversized list', () => {
  assert.deepEqual(previewSignals('  '), [])
  assert.match(previewSignals('a'.repeat(201))[0].message, /Too long/)
  assert.match(previewSignals('hiring SDRs\n'.repeat(21))[0].message, /No lines were checked/)
})

test('time limits name the earlier event without exposing internal condition IDs', () => {
  const [{ message }] = previewSignals('raised seed funding and hiring SDRs within 30 days of the raise and within 7 days')
  assert.doesNotMatch(message, /\bC\d+\b/)
  assert.match(message, /within 30 days of “[^”]*seed[^”]*”, and within the last 7 days/i)
})
