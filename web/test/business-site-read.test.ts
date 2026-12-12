// "Read from my website" on the Business page: what the read's answer does to the open form. It only ever fills the form;
// nothing is saved until the person presses Save. A failed read changes nothing and says why in plain words.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { siteReadAddress, siteReadFill, type SiteReadForm } from '../lib/business-site-read.ts'

const blank: SiteReadForm = { business_name: 'Bright Smile', sells: '', website: 'brightsmile.example', summary: '', who: '', industries: '', sizes: '', where: '', signals: '', exclude: '' }
const answer = { icp: { summary: 'Independent dental practices that want online booking.', who: ['Practice owner', 'Office manager'], industries: ['Dental'], sizes: [], where: ['Ohio'], signals: ['Opening a second location'], exclude: ['Hospital groups'] }, sells: 'Online booking for dental practices', source: 'https://brightsmile.example/' }

test('the address typed in the form is what gets read; an empty or malformed one is refused before any request', () => {
  assert.deepEqual(siteReadAddress(' brightsmile.example '), { url: 'https://brightsmile.example' })
  assert.deepEqual(siteReadAddress('http://brightsmile.example/about'), { url: 'http://brightsmile.example/about' })
  for (const bad of ['', '   ', 'not a site', 'ftp://x.example', 'https://'])
    assert.equal('error' in siteReadAddress(bad), true, bad)
})
test('a profile read from the site fills what you sell and every buyer field, one list entry per line, and keeps the company name', () => {
  const r = siteReadFill(blank, 200, answer)
  assert.equal(r.ok, true)
  assert.deepEqual(r.form, { business_name: 'Bright Smile', sells: 'Online booking for dental practices', website: 'brightsmile.example', summary: 'Independent dental practices that want online booking.', who: 'Practice owner\nOffice manager', industries: 'Dental', sizes: '', where: 'Ohio', signals: 'Opening a second location', exclude: 'Hospital groups' })
  assert.match(r.message, /brightsmile\.example/); assert.match(r.message, /Save/, 'says nothing is saved until Save')
})
test('what the site did not state never wipes what is already in the form', () => {
  const typed = { ...blank, sells: 'Booking software', sizes: '1-50 employees', where: 'Ontario' }
  const r = siteReadFill(typed, 200, { icp: { ...answer.icp, where: [], sizes: [] }, sells: '', source: answer.source })
  assert.equal(r.form.sells, 'Booking software'); assert.equal(r.form.sizes, '1-50 employees'); assert.equal(r.form.where, 'Ontario')
  assert.equal(r.form.summary, answer.icp.summary)
})
test('a read that fails changes nothing and says why in plain words, never a raw code', () => {
  const typed = { ...blank, summary: 'Dentists' }
  const cases: [number, unknown][] = [[422, { error: 'js_only' }], [502, { error: 'provider_failed', message: 'The AI provider did not return an answer, so nothing was filled in. Try again shortly.' }], [429, { error: 'Too many requests. Try again later.' }], [400, { error: 'not_public' }], [502, { error: 'fetch_failed' }], [500, null], [0, null], [200, { free: true, facts: [{ kind: 'title', text: 'Bright Smile' }] }], [200, { icp: { summary: '' } }]]
  for (const [status, body] of cases) {
    const r = siteReadFill(typed, status, body)
    assert.equal(r.ok, false, JSON.stringify(body)); assert.deepEqual(r.form, typed)
    assert.ok(r.message.length > 20 && /[.!]$/.test(r.message), r.message)
    assert.doesNotMatch(r.message, /js_only|provider_failed|not_public|fetch_failed|undefined|null/)
  }
})
test('answer text of the wrong kind is ignored, not shown', () => {
  const r = siteReadFill(blank, 200, { icp: { summary: 'Dental practices', who: ['Owner', 7, '', '  Manager  '], industries: 'Dental', exclude: null }, sells: 42, source: 'https://brightsmile.example/' })
  assert.equal(r.ok, true); assert.equal(r.form.who, 'Owner\nManager'); assert.equal(r.form.industries, ''); assert.equal(r.form.sells, '')
})
