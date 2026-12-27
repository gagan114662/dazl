import assert from 'node:assert/strict'
import { test } from 'node:test'
import { playAllowance, previewWatchTime, readPlayPreview, reviewedWatchTime } from '../lib/play-preview.ts'

test('#2345 previews the scheduled route and free trial rather than manual Pro funding', () => {
  const usage = { has_key: true, plan: 'pro' as const, scan_limit: null, scheduled_model: 'subscription' as const }
  assert.match(playAllowance(usage, false), /Dazl subscription/)
  assert.doesNotMatch(playAllowance(usage, false), /connected provider/)
  assert.match(playAllowance({ ...usage, scheduled_model: 'provider' }, false), /connected provider/)
  const keyless = { ...usage, has_key: false }
  assert.match(playAllowance(keyless, false), /pauses without one/)
  assert.match(playAllowance({ ...keyless, scheduled_trial: { cap: 3, state: 'eligible' } }, true), /up to 3 trial searches/)
  assert.match(playAllowance({ ...keyless, scheduled_trial: { cap: 3, state: 'exhausted' } }, true), /used up/)
})

test('#2345 reads a fresh server clock and refuses expired preview times', async t => {
  const now = 1800000000
  const id = 'a'.repeat(24)
  let previewNow: number | undefined = now
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(url, '/api/usage?scheduled_watch=' + id)
    assert.equal(options?.cache, 'no-store')
    return Response.json({ preview_now: previewNow, has_key: false, plan: 'pro', scan_limit: null, scheduled_model: 'subscription' })
  })
  const preview = await readPlayPreview(id)
  assert.equal(preview?.now, now)
  const interval = 604800
  const date = previewWatchTime(now, interval)
  assert.equal(reviewedWatchTime(now + 30, interval, date), date)
  assert.equal(reviewedWatchTime(now + 121, interval, date), null)
  assert.equal(reviewedWatchTime(now, interval, now + interval - 1), null)
  previewNow = undefined
  assert.equal(await readPlayPreview(id), null)
})
