import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readModelSignals, signalInterpretationGuidance } from '../lib/scan/signal-model.ts'

const original = ['Eröffnet einen neuen Standort', 'ne recrute plus de SDR']
// A Claude subscription read these existing issue and preview wordings in one request.
const recording = readFileSync(new URL('./fixtures/signal-model-2084/reading.json', import.meta.url), 'utf8')

test('#2084: one bounded reading keeps the original untranslated wording beside each interpretation', async () => {
  let calls = 0
  let max = 0
  let prompt = ''
  const readings = await readModelSignals(original, '', async (_key, request, _fetch, maxTokens) => {
    calls++
    prompt = request
    max = maxTokens ?? 0
    return recording
  })
  const recorded = JSON.parse(recording) as (string | null)[]
  assert.equal(calls, 1)
  assert.equal(max, 2048)
  assert.ok(original.every(wording => prompt.includes(JSON.stringify(wording))))
  assert.equal(readings.length, 2)
  assert.deepEqual(readings.map(reading => reading.original), original.filter((_, i) => typeof recorded[i] === 'string' && recorded[i]!.trim()))
  assert.ok(readings.every(reading => reading.interpretation === recorded[reading.index]?.trim()))
  assert.ok(/opening.*location/i.test(readings[0].interpretation))
  assert.ok(/no longer hiring/i.test(readings[1].interpretation))
  const guidance = signalInterpretationGuidance(readings)
  assert.ok(readings.every(reading => guidance.includes(JSON.stringify(reading.original))))
})

test('#2084: an unrelated recorded model response is not used as a signal interpretation', async () => {
  const unrelated = readFileSync(new URL('./fixtures/qualification-semantic/nettle-real-response.json', import.meta.url), 'utf8')
  const readings = await readModelSignals(original, '', async () => unrelated)
  assert.deepEqual(readings, [])
})

test('#2084: a reclaimed search does not pay for the same reading again', async () => {
  const readings = await readModelSignals(original, '', async () => { throw new Error('unexpected reading') }, undefined, 2)
  assert.deepEqual(readings, [])
})

test('#2084: already understood wording needs no extra reading', async () => {
  const readings = await readModelSignals(['Wir stellen SDRs ein'], '', undefined)
  assert.deepEqual(readings, [])
})
