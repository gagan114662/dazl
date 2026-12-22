import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { userMessage } from '../lib/discover/agent.ts'
import { readModelSignals, signalInterpretationGuidance } from '../lib/scan/signal-model.ts'

test('#2084: the discovery request carries the original wording with its recorded interpretation', async () => {
  const wording = ['Eröffnet einen neuen Standort', 'ne recrute plus de SDR']
  const recording = readFileSync(new URL('./fixtures/signal-model-2084/reading.json', import.meta.url), 'utf8')
  const readings = await readModelSignals(wording, '', async () => recording)
  const guidance = signalInterpretationGuidance(readings)
  assert.ok(guidance)
  const message = userMessage({ query: 'Independent firms', reviewedSignals: wording, signalGuidance: guidance }, '2026-12-22', 5)
  assert.ok(message.includes(guidance))
  assert.ok(message.split('\n').includes('REVIEWED SIGNALS TO LOOK FOR: ' + JSON.stringify(wording)))
})
