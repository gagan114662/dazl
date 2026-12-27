import assert from 'node:assert/strict'
import { test } from 'node:test'
import { playAllowance, previewWatchTime, readPlayPreview, reviewedWatchTime } from '../lib/play-preview.ts'

test('#2345 previews the scheduled route and free trial rather than manual Pro funding', () => {
  const usage = { has_key: true, plan: 'pro' as const, scan_limit: null, scans_used: 0, scheduled_model: 'subscription' as const }
  assert.match(playAllowance(usage, false), /Dazl subscription/)
  assert.doesNotMatch(playAllowance(usage, false), /connected provider/)
  assert.match(playAllowance({ ...usage, scheduled_model: 'provider' }, false), /connected provider/)
  const keyless = { ...usage, has_key: false }
  assert.match(playAllowance(keyless, false), /pauses without one/)
  const passwordTrial = { ...keyless, scheduled_trial: { cap: 1, state: 'eligible' as const } }
  assert.match(playAllowance(passwordTrial, true), /free trial allowance \(up to 1 trial search in total\)\. Eligibility is checked again/)
  assert.equal(playAllowance({ ...passwordTrial, scheduled_trial: { cap: 1, state: 'exhausted' } }, true), 'The free trial allowance is used up. This play cannot run on it.')
  // An eligible trial can have used attempts already. The monthly scan count cannot tell us how many remain.
  const eligibleTrial = { ...keyless, scans_used: 49, scheduled_trial: { cap: 3, state: 'eligible' as const } }
  const trialCopy = playAllowance(eligibleTrial, true)
  assert.match(trialCopy, /currently eligible to use the free trial allowance \(up to 3 trial searches in total\)/)
  assert.doesNotMatch(trialCopy, /searches left/)
})

test('#2345 shows the remaining monthly allowance, including an exhausted quota', () => {
  const usage = { has_key: true, plan: 'free' as const, scan_limit: 50, scheduled_model: 'provider' as const }
  assert.match(playAllowance({ ...usage, scans_used: 49 }, true), /1 of 50 workspace searches left this month/)
  assert.match(playAllowance({ ...usage, scans_used: 50 }, false), /monthly allowance of 50 workspace searches is used up/)
  assert.match(playAllowance({ ...usage, scans_used: 51 }, false), /monthly allowance of 50 workspace searches is used up/)
  assert.match(playAllowance({ ...usage, plan: 'pro', scan_limit: null, scans_used: 51 }, false), /No monthly search-count limit/)
})

test('#2345 an eligible scheduled trial still needs monthly quota', () => {
  const usage = { has_key: false, plan: 'free' as const, scan_limit: 50, scans_used: 50, scheduled_model: 'subscription' as const,
    scheduled_trial: { cap: 3, state: 'eligible' as const } }
  assert.match(playAllowance(usage, true), /monthly allowance of 50 workspace searches is used up/)
  assert.match(playAllowance(usage, true), /up to 3 trial searches in total/)
  assert.doesNotMatch(playAllowance({ ...usage, scans_used: 49 }, true), /monthly allowance .* is used up/)
})

test('#2345 reads a fresh server clock and refuses expired preview times', async t => {
  const now = 1800000000
  const id = 'a'.repeat(24)
  let previewNow: number | undefined = now
  let searchesUsed: number | undefined = 4
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(url, '/api/usage?scheduled_watch=' + id)
    assert.equal(options?.cache, 'no-store')
    return Response.json({ preview_now: previewNow, has_key: false, plan: 'pro', scan_limit: null, scans_used: searchesUsed, scheduled_model: 'subscription' })
  })
  const preview = await readPlayPreview(id)
  assert.equal(preview?.now, now)
  assert.equal(preview?.usage.scans_used, 4)
  const interval = 604800
  const date = previewWatchTime(now, interval)
  assert.equal(reviewedWatchTime(now + 30, interval, date), date)
  assert.equal(reviewedWatchTime(now + 121, interval, date), null)
  assert.equal(reviewedWatchTime(now, interval, now + interval - 1), null)
  for (const count of [undefined, -1, 1.5]) {
    searchesUsed = count
    assert.equal(await readPlayPreview(id), null)
  }
  searchesUsed = 4
  previewNow = undefined
  assert.equal(await readPlayPreview(id), null)
})
