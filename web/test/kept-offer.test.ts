// GetFoolish/dazl-qa#4: the public home page keeps what a first-time visitor typed (what they sell, their website, who
// buys it) in their own browser. After sign-up the first-run steps read it once, so nobody types it a second time.
// Pinned here: what counts as a usable kept offer, how it is shortened for the "What you sell" field, and that the
// first-run screen reads it only for an empty profile and clears it only after the profile is saved.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { KEPT_OFFER_KEY, KEPT_OFFER_MAX_AGE_MS, clearKeptOffer, fitSells, readKeptOffer } from '../lib/kept-offer.ts'

const NOW = Date.UTC(2026, 11, 7, 12)
const DAY = 24 * 60 * 60 * 1000
const store = (value: string | null) => {
  const items = new Map<string, string>(value === null ? [] : [[KEPT_OFFER_KEY, value]])
  return { items, getItem: (k: string) => items.get(k) ?? null, removeItem: (k: string) => { items.delete(k) } }
}
const draft = (over: Record<string, unknown> = {}) => JSON.stringify({ offer: 'Scheduling software for dental practices', website: 'acme.com', buyer: 'Practice owners', at: NOW - 60_000, ...over })
const throwing = { getItem: () => { throw new Error('blocked') }, removeItem: () => { throw new Error('blocked') } }

test('the key and the age limit are the ones the home page uses', () => {
  assert.equal(KEPT_OFFER_KEY, 'dazl.draft-offer.v1')
  assert.equal(KEPT_OFFER_MAX_AGE_MS, 7 * DAY)
})

test('a fresh kept offer is read back with its three fields', () => {
  assert.deepEqual(readKeptOffer(store(draft()), NOW), { offer: 'Scheduling software for dental practices', website: 'acme.com', buyer: 'Practice owners' })
})

test('an empty website and an empty buyer are allowed', () => {
  assert.deepEqual(readKeptOffer(store(draft({ website: '', buyer: '' })), NOW), { offer: 'Scheduling software for dental practices', website: '', buyer: '' })
})

test('nothing is read when the key is absent or there is no storage', () => {
  assert.equal(readKeptOffer(store(null), NOW), null)
  assert.equal(readKeptOffer(null, NOW), null)
  assert.equal(readKeptOffer(undefined, NOW), null)
})

test('nothing is read from text that is not JSON', () => {
  for (const raw of ['', 'not json', '{"offer":', 'undefined']) assert.equal(readKeptOffer(store(raw), NOW), null, raw)
})

test('nothing is read from JSON that is not an object', () => {
  for (const raw of ['null', '"a string"', '42', 'true', '[]', JSON.stringify([JSON.parse(draft())])]) assert.equal(readKeptOffer(store(raw), NOW), null, raw)
})

test('nothing is read when a field has the wrong type or is missing', () => {
  const wrong: Record<string, unknown>[] = [
    { offer: 42 }, { offer: null }, { offer: ['x'] }, { offer: undefined },
    { website: 7 }, { website: null }, { website: undefined },
    { buyer: {} }, { buyer: null }, { buyer: undefined },
    { at: '1765108800000' }, { at: null }, { at: undefined },
  ]
  for (const over of wrong) assert.equal(readKeptOffer(store(draft(over)), NOW), null, JSON.stringify(over))
  // JSON has no NaN or Infinity; a number too large to hold is still refused
  assert.equal(readKeptOffer(store(draft().replace(/"at":\d+/, '"at":1e999')), NOW), null)
})

test('nothing is read when the offer is empty or only spaces', () => {
  assert.equal(readKeptOffer(store(draft({ offer: '' })), NOW), null)
  assert.equal(readKeptOffer(store(draft({ offer: ' \n\t ' })), NOW), null)
})

test('a kept offer older than 7 days is not read; one exactly 7 days old still is', () => {
  assert.ok(readKeptOffer(store(draft({ at: NOW - 7 * DAY })), NOW))
  assert.equal(readKeptOffer(store(draft({ at: NOW - 7 * DAY - 1 })), NOW), null)
  assert.equal(readKeptOffer(store(draft({ at: 0 })), NOW), null)
})

test('a time more than a day in the future is not read; a clock that is a little ahead is', () => {
  assert.ok(readKeptOffer(store(draft({ at: NOW + 60_000 })), NOW))
  assert.ok(readKeptOffer(store(draft({ at: NOW + DAY })), NOW))
  assert.equal(readKeptOffer(store(draft({ at: NOW + DAY + 1 })), NOW), null)
})

test('nothing is read when the current time is not a real number', () => {
  assert.equal(readKeptOffer(store(draft()), Number.NaN), null)
})

test('the fields are trimmed', () => {
  assert.deepEqual(readKeptOffer(store(draft({ offer: '  Bookkeeping for cafes \n', website: ' cafe-books.example ', buyer: '\tCafe owners ' })), NOW), { offer: 'Bookkeeping for cafes', website: 'cafe-books.example', buyer: 'Cafe owners' })
})

test('the fields are capped: offer 1200, website 300, buyer 300', () => {
  const kept = readKeptOffer(store(draft({ offer: 'a'.repeat(5000), website: 'w'.repeat(5000), buyer: 'b'.repeat(5000) })), NOW)
  assert.equal(kept?.offer.length, 1200)
  assert.equal(kept?.website.length, 300)
  assert.equal(kept?.buyer.length, 300)
  // capped after trimming, and never left with a space at the end
  const spaced = readKeptOffer(store(draft({ offer: `   ${'a'.repeat(1199)} b` })), NOW)
  assert.equal(spaced?.offer, 'a'.repeat(1199))
})

test('storage that throws reads as nothing kept', () => {
  assert.equal(readKeptOffer(throwing, NOW), null)
})

test('clearing removes the key and leaves other keys alone', () => {
  const s = store(draft())
  s.items.set('other', 'kept')
  clearKeptOffer(s)
  assert.equal(s.items.has(KEPT_OFFER_KEY), false)
  assert.equal(s.items.get('other'), 'kept')
  assert.equal(readKeptOffer(s, NOW), null)
})

test('clearing never throws', () => {
  assert.doesNotThrow(() => clearKeptOffer(throwing))
  assert.doesNotThrow(() => clearKeptOffer(null))
  assert.doesNotThrow(() => clearKeptOffer(undefined))
  assert.doesNotThrow(() => clearKeptOffer(store(null)))
})

test('fitSells leaves an offer that fits as it is, with spaces tidied', () => {
  assert.equal(fitSells('Scheduling software for dental practices', 150), 'Scheduling software for dental practices')
  assert.equal(fitSells('  Scheduling   software\nfor dental practices ', 150), 'Scheduling software for dental practices')
  assert.equal(fitSells('x'.repeat(150), 150), 'x'.repeat(150))
  assert.equal(fitSells('', 150), '')
})

test('fitSells cuts a long offer at a word boundary', () => {
  assert.equal(fitSells('alpha beta gamma', 12), 'alpha beta')
  // the limit falls exactly at the end of a word: that word is kept whole
  assert.equal(fitSells('alpha beta gamma', 10), 'alpha beta')
  assert.equal(fitSells('alpha beta gamma', 11), 'alpha beta')
  // punctuation left hanging at the cut is dropped
  assert.equal(fitSells('We sell rota software, payroll and more', 24), 'We sell rota software')
})

test('fitSells cuts one long word at the limit when there is no word boundary to use', () => {
  assert.equal(fitSells('x'.repeat(200), 150), 'x'.repeat(150))
  assert.equal(fitSells('supercalifragilistic', 5), 'super')
})

test('fitSells never returns more than the limit', () => {
  const long = 'We build and run scheduling, reminders and billing software for independent dental practices across the country. '.repeat(12)
  for (const max of [0, 1, 2, 3, 10, 149, 150, 151, 400]) {
    const out = fitSells(long, max)
    assert.ok(out.length <= max, `${max}: ${out.length}`)
    assert.equal(out, out.trim())
  }
  assert.equal(fitSells(long, 0), '')
  assert.equal(fitSells(long, -5), '')
  assert.equal(fitSells(long, Number.NaN), '')
  const out = fitSells(long, 150)
  assert.ok(out.length > 100, 'most of the room is used')
  assert.ok(long.startsWith(out), 'the start of the offer, unchanged')
  assert.match(long.slice(out.length), /^[\s.,;:]/, 'the cut is at the end of a word')
})

// --- the first-run screen's wiring, read from its source (as other page-wiring tests here do) ---

const firstRun = readFileSync(new URL('../app/app/first-run.tsx', import.meta.url), 'utf8')

test('first-run imports the kept-offer module', () => {
  assert.match(firstRun, /import \{[^}]*\breadKeptOffer\b[^}]*\} from '@\/lib\/kept-offer'/)
  assert.match(firstRun, /import \{[^}]*\bclearKeptOffer\b[^}]*\} from '@\/lib\/kept-offer'/)
  assert.match(firstRun, /import \{[^}]*\bfitSells\b[^}]*\} from '@\/lib\/kept-offer'/)
})

test('first-run reads the kept offer in one place, only when the saved profile has no website and nothing in sells', () => {
  assert.equal(firstRun.match(/readKeptOffer\(/g)?.length, 1, 'read in exactly one place')
  const at = firstRun.indexOf('readKeptOffer(')
  const line = firstRun.slice(firstRun.lastIndexOf('\n', at) + 1, firstRun.indexOf('\n', at))
  assert.match(line, /= profile && !profile\.website && !profile\.sells \? readKeptOffer\(keptOfferStorage\(\), Date\.now\(\)\) : null$/, 'guarded by the saved profile being empty for both fields')
  // after the saved profile has gone into the fields, inside the mount effect
  const saved = firstRun.indexOf("setWebsite(String(profile.website ?? ''))")
  const effectEnd = firstRun.indexOf('  }, [])', at)
  assert.ok(saved >= 0 && saved < at && effectEnd > at)
})

test('first-run never overwrites a field that already has something in it', () => {
  assert.match(firstRun, /setWebsite\(prev => prev\.trim\(\) \? prev : /)
  assert.match(firstRun, /setSells\(prev => prev\.trim\(\) \? prev : /)
  assert.match(firstRun, /fitSells\(kept\.offer, SELLS_MAX\)/)
  assert.match(firstRun, /const SELLS_MAX = 150\b/)
  assert.match(firstRun, /maxLength=\{SELLS_MAX\} value=\{sells\}/, 'the limit the field itself enforces')
})

test('first-run says, beside each pre-filled field, that it was kept from the home page', () => {
  assert.match(firstRun, /const KEPT_NOTE = 'We kept what you wrote on the home page\. Change it if you like\.'/)
  assert.match(firstRun, /data-testid="kept-website-note"[^>]*>\{KEPT_NOTE\}/)
  assert.match(firstRun, /data-testid="kept-sells-note"[^>]*>\{KEPT_NOTE\}/)
})

test('first-run clears the kept offer only after a profile save succeeded', () => {
  const clears = [...firstRun.matchAll(/clearKeptOffer\(/g)].map(m => m.index)
  const saves = [...firstRun.matchAll(/fetch\('\/api\/settings\/profile', \{ method: 'POST'/g)].map(m => m.index)
  assert.equal(saves.length, 2, 'the two existing profile saves, no new one')
  assert.equal(clears.length, saves.length, 'cleared once per save')
  for (const [i, save] of saves.entries()) {
    const clear = clears[i]
    assert.ok(clear > save, 'cleared after the save is sent')
    const between = firstRun.slice(save, clear)
    assert.match(between, /if \(!(sr\?|r)\.ok\) (\{[^\n]*return \}|return )/, 'a failed save returns before the clear')
    assert.doesNotMatch(between, /\n {2}(async )?function /, 'in the same function as the save')
  }
})

test('the kept offer goes nowhere but the fields: no new request, nothing new sent', () => {
  assert.equal(firstRun.match(/\bfetch\(/g)?.length, 10, 'the same requests as before this change')
  assert.doesNotMatch(firstRun, /kept\.buyer/)
  assert.doesNotMatch(firstRun, /JSON\.stringify\([^\n]*\bkept\b/)
  assert.doesNotMatch(firstRun, /localStorage/, 'storage is reached only through the module')
})
