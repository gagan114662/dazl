import { test } from 'node:test'
import assert from 'node:assert/strict'
import { previewSignals } from '../lib/signal-preview.ts'

test('#2084: an unreadable signal asks for a review without requiring English', () => {
  // The input is the French wording used in the live preview reproduction.
  assert.deepEqual(previewSignals('Nous recrutons bientôt'), [{
    line: 1,
    message: 'No clear search condition found in this preview. Check the original signal. Keep any exclusions.',
  }])
})

test('#2084: the German signal in the preview capture does not require English', () => {
  assert.deepEqual(previewSignals('Eröffnet einen neuen Standort'), [{
    line: 1,
    message: 'No clear search condition found in this preview. Check the original signal. Keep any exclusions.',
  }])
})
