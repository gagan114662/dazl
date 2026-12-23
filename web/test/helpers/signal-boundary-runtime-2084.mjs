import assert from 'node:assert/strict'

if (process.env.DAZL_SIGNAL_BOUNDARY === 'control') {
  await import('../../lib/scan/targeting.ts')
} else if (process.env.DAZL_SIGNAL_BOUNDARY === 'outcome') {
  const { scanOutcome } = await import('../../lib/scan/scan-outcome.ts')
  const record = { id: 'j1', status: 'done', error: null, candidates: 3, verified: 2, needs_review: 1, dropped: 0, lead_count: 3 }
  const base = scanOutcome(record)
  const raw = scanOutcome({ ...record, query: 'Independent firms', icp: JSON.stringify({ signals: ['stellt SDRs ein'] }) })
  assert.deepEqual(raw, base)
  const readings = [{ text: 'stellt SDRs ein', path: 'wording_table', negated: false }]
  const supplied = scanOutcome({ ...record, wordings: readings })
  assert.deepEqual(supplied.wordings, readings)
  assert.deepEqual({ ...supplied, wordings: undefined }, { ...base, wordings: undefined })
} else if (['wordings', 'wordings-control'].includes(process.env.DAZL_SIGNAL_BOUNDARY)) {
  const { readHiringWording } = await import('../../lib/scan/signal-wordings.ts')
  const roleOk = role => /^SDRs?$/i.test(role)
  assert.deepEqual(readHiringWording('stellt SDRs ein', roleOk), { state: 'hiring', role: 'SDRs' })
  assert.deepEqual(readHiringWording('stellt keine SDRs ein', roleOk), { state: 'not_hiring', role: 'SDRs' })
} else {
  throw new Error('signal boundary: unknown mode')
}
