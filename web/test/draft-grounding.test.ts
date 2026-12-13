// Lane DRAFTS: every machine-written draft must cite the lead's real evidence and the seller's own offer, and add nothing
// of its own. The check (lib/outreach/draft-grounding.ts) is lexical: it names no industry, place or job title, so the same
// rules hold for any business anywhere. Sellers and buyers below are deliberately unrelated to one another.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groundingIssues } from '../lib/outreach/draft-grounding.ts'
import { composeDraftCopy, composeFollowupCopy, draftGroundingContext, supportedEvidence } from '../lib/outreach/draft-copy.ts'
import { draftPrompt, followupPrompt } from '../lib/outreach/draft-prompts.ts'

const ctx = {
  evidence: 'Harbour Bakehouse opened a second production kitchen in Leeds and is adding 12 wholesale routes',
  offer: 'refrigerated van leasing for food producers',
  sellerName: 'Coldline Fleet', company: 'Harbour Bakehouse', contactName: 'Dana Okafor',
}
const good = { subject: 'Your second kitchen', body: 'Hi Dana,\n\nI saw on a public page that Harbour Bakehouse opened a second production kitchen and is adding 12 wholesale routes.\n\nAt Coldline Fleet we lease refrigerated vans to food producers.\n\nOpen to a short call?\n\nThanks,' }

test('a draft that refers to the stored evidence and the seller offer in its own words passes', () => {
  assert.deepEqual(groundingIssues(good, ctx), [])
})

test('a generic opener that could be sent to anyone does not cite the evidence, even though it names the company and person', () => {
  const d = { subject: 'Quick question for Harbour Bakehouse', body: 'Hi Dana,\n\nI saw the recent news about Harbour Bakehouse and wanted to reach out.\n\nAt Coldline Fleet we lease refrigerated vans to food producers.\n\nThanks,' }
  assert.deepEqual(groundingIssues(d, ctx), ['evidence_not_cited'])
})

test('a draft that never says what the seller offers is refused; the signature alone is not the offer', () => {
  const d = { body: 'Hi Dana,\n\nI saw Harbour Bakehouse opened a second production kitchen in Leeds.\n\nWould love to connect and explore synergies.\n\nThanks,\nColdline Fleet' }
  assert.deepEqual(groundingIssues(d, ctx), ['offer_not_cited'])
  // the offer shares a word with the seller name: that word in the signature still does not count
  const named = { ...ctx, offer: 'fleet leasing', sellerName: 'Coldline Fleet' }
  assert.deepEqual(groundingIssues(d, named), ['offer_not_cited'])
})

test('unfilled slots are refused in subject and body, in every common shape', () => {
  for (const slot of ['[Name]', '[Your Company]', '{{company}}', '{first_name}', '${company}', '<first name>', '%FIRSTNAME%', 'FIRST_NAME', 'COMPANY NAME', 'XXX', 'TBD']) {
    assert.ok(groundingIssues({ ...good, body: good.body.replace('Dana', slot) }, ctx).includes('placeholder'), `${slot} in the body`)
    assert.ok(groundingIssues({ ...good, subject: `For ${slot}` }, ctx).includes('placeholder'), `${slot} in the subject`)
  }
})

test('a bracketed phrase the stored evidence itself carries is a quotation, not a slot', () => {
  const c = { ...ctx, evidence: `${ctx.evidence} [updated]` }
  assert.deepEqual(groundingIssues({ ...good, body: good.body.replace('wholesale routes.', 'wholesale routes [updated].') }, c), [])
})

test('a figure the stored words do not have is an invented fact: percentages, amounts, counts and years', () => {
  for (const claim of ['We cut delivery costs by 40%.', 'Clients save $5,000 a month.', 'We work with 300 producers.', 'Founded in 2011.', 'You are adding 15 wholesale routes.']) {
    assert.ok(groundingIssues({ ...good, body: `${good.body}\n${claim}` }, ctx).includes('unsupported_number'), claim)
  }
  // figures the evidence, the offer or the seller's own settings carry are supported, and so is the length of the call asked for
  assert.deepEqual(groundingIssues({ ...good, body: `${good.body}\nA 15-minute call would do.` }, ctx), [])
  assert.deepEqual(groundingIssues({ ...good, body: `${good.body}\nWe have run vans since 2011.` }, { ...ctx, support: ['Family business since 2011'] }), [])
})

test('a link is allowed only when the caller allows it (the booking link); any other is refused', () => {
  const withLink = (u: string) => ({ ...good, body: `${good.body}\nBook here: ${u}` })
  assert.ok(groundingIssues(withLink('https://calendar.example/coldline'), ctx).includes('unsupported_link'))
  assert.ok(groundingIssues(withLink('www.case-studies.example'), ctx).includes('unsupported_link'))
  assert.deepEqual(groundingIssues(withLink('https://calendar.example/coldline.'), { ...ctx, allowedUrls: ['https://calendar.example/coldline', null] }), [])
})

test('with no stored evidence nothing can be cited and nothing is required; the other rules still apply', () => {
  const none = { ...ctx, evidence: '' }
  const d = { body: 'Hi Dana,\n\nAt Coldline Fleet we lease refrigerated vans to food producers.\n\nOpen to a short call?\n\nThanks,' }
  assert.deepEqual(groundingIssues(d, none), [])
  assert.deepEqual(groundingIssues({ body: d.body.replace('Dana', '[Name]') + '\nWe serve 300 producers.' }, none), ['placeholder', 'unsupported_number'])
})

test('other languages and scripts: the same rules, no word list needed', () => {
  const de = { evidence: 'Die Schreinerei Hofmann eröffnet eine zweite Werkstatt in Graz', offer: 'Absauganlagen für Holzwerkstätten', sellerName: 'Luftwerk', company: 'Schreinerei Hofmann', contactName: '' }
  assert.deepEqual(groundingIssues({ body: 'Guten Tag,\n\nich habe gelesen, dass Sie eine zweite Werkstatt in Graz eröffnen.\n\nLuftwerk baut Absauganlagen für Holzwerkstätten.\n\nDanke,' }, de), [])
  assert.deepEqual(groundingIssues({ body: 'Guten Tag,\n\nich habe Ihre Neuigkeiten gesehen.\n\nLuftwerk baut Absauganlagen für Holzwerkstätten.\n\nDanke,' }, de), ['evidence_not_cited'])
  const ja = { evidence: '山田製作所は大阪に新工場を開設しました', offer: '工場向けの省エネ空調設備', sellerName: 'Kaze', company: '山田製作所', contactName: '' }
  assert.deepEqual(groundingIssues({ body: 'はじめまして。\n\n大阪に新工場を開設されたと拝見しました。\n\n弊社は工場向けの省エネ空調設備を提供しています。' }, ja), [])
  assert.deepEqual(groundingIssues({ body: 'はじめまして。\n\n最近のニュースを拝見しました。\n\n弊社は工場向けの省エネ空調設備を提供しています。' }, ja), ['evidence_not_cited'])
})

// ---- the template composer is grounded by construction: it must pass the same check for unrelated sellers and buyers ----
const PAIRS: { seller: string; offer: string; lead: Parameters<typeof composeDraftCopy>[0] }[] = [
  { seller: 'Coldline Fleet', offer: 'Refrigerated van leasing for food producers', lead: { name: 'Dana Okafor', company: 'Harbour Bakehouse', signal: 'expanding', confidence: 80, evidence_excerpt: 'Harbour Bakehouse opened a second production kitchen in Leeds and is adding 12 wholesale routes.' } },
  { seller: 'Tidewater Legal', offer: 'We handle commercial lease disputes for independent retailers.', lead: { name: '', company: 'Kiln & Clay Studio', signal: 'moving premises', confidence: 70, evidence_excerpt: 'WE ARE MOVING TO A LARGER SHOP ON MARKET STREET THIS AUTUMN' } },
  { seller: 'Ngozi Adeyemi', offer: 'bookkeeping and payroll for clinics in Lagos', lead: { name: 'Dr. Tunde Bello', company: 'Bello Family Clinic', signal: 'new branch', confidence: 90, evidence_excerpt: 'Our third branch in Ikeja starts seeing patients in March', event_date: '2026-03-02', event_date_proof: 'published' } },
  { seller: 'Luftwerk', offer: 'Absauganlagen für Holzwerkstätten', lead: { name: 'Jonas Hofmann', company: 'Schreinerei Hofmann', signal: 'Erweiterung', confidence: 75, evidence_excerpt: 'Die Schreinerei Hofmann eröffnet eine zweite Werkstatt in Graz.' } },
  { seller: 'dazl', offer: 'Helps small teams find buyers from public pages', lead: { name: 'Sam', company: 'Orbit Tutors', signal: 'hiring tutors', signal_kind: 'hiring', confidence: 60, evidence_excerpt: 'Maths Tutor (evenings)' } },
]
test('the first draft and every follow-up template pass the grounding check for unrelated businesses, with no slot and no link', () => {
  for (const p of PAIRS) {
    const g = draftGroundingContext(p.lead, p.seller, p.offer)
    assert.ok(g.evidence, `${p.seller}: fixture has evidence`)
    assert.deepEqual(groundingIssues(composeDraftCopy(p.lead, p.seller, p.offer), g), [], `${p.seller}: first draft`)
    for (const kind of ['cold_nudge', 'cold_last', 'reply_nudge', 'reply_last'] as const) {
      const body = composeFollowupCopy(kind, p.lead, p.seller, p.offer, null)
      assert.deepEqual(groundingIssues({ body }, g), [], `${p.seller}: ${kind}\n${body}`)
      assert.doesNotMatch(body, /https?:\/\/|www\.|examples/, `${p.seller}: ${kind} pastes no link and promises no examples`)
      const booked = composeFollowupCopy(kind, p.lead, p.seller, p.offer, 'https://calendar.example/x')
      assert.deepEqual(groundingIssues({ body: booked }, { ...g, allowedUrls: ['https://calendar.example/x'] }), [], `${p.seller}: ${kind} with the booking link`)
    }
  }
})

test('a lead with no named person is greeted plainly; a lead with no checked evidence gets no claim about it, in drafts and follow-ups', () => {
  const noName = composeDraftCopy(PAIRS[1].lead, PAIRS[1].seller, PAIRS[1].offer)
  assert.match(noName.body, /^Hi there,/)
  assert.match(noName.subject, /Kiln & Clay Studio/)
  // human-confirmed only, held for review, and an excerpt with no recorded check: none of these is evidence a draft may state
  const unsupported = [
    { ...PAIRS[0].lead, confidence: null, human_confirmed_at: 1800000000 },
    { ...PAIRS[0].lead, review_reason: 'quote not found on the page' },
    { ...PAIRS[0].lead, evidence_excerpt: null, human_confirmed_at: 1800000000 },
  ]
  for (const lead of unsupported) {
    assert.equal(supportedEvidence(lead), '')
    for (const body of [composeDraftCopy(lead, 'Coldline Fleet', PAIRS[0].offer).body, composeFollowupCopy('cold_nudge', lead, 'Coldline Fleet', PAIRS[0].offer), composeFollowupCopy('reply_last', lead, 'Coldline Fleet', PAIRS[0].offer)]) {
      assert.doesNotMatch(body, /kitchen|Leeds|wholesale|expanding/, 'neither the excerpt nor the scan summary is stated')
      assert.match(body, /refrigerated van leasing/, 'the seller offer is still stated')
    }
  }
})

test('a follow-up with no offer on record states none, and one with no seller name does not read broken', () => {
  const body = composeFollowupCopy('cold_nudge', PAIRS[0].lead, 'Coldline Fleet', '')
  assert.doesNotMatch(body, /we offer|At Coldline/)
  assert.match(body, /second production kitchen/)
  assert.doesNotMatch(composeFollowupCopy('cold_last', PAIRS[0].lead, '', PAIRS[0].offer), /At ,/)
})

test('the instructions name no industry, place, job title or example signal, and show the model only checked evidence', () => {
  const lead = { company: 'Harbour Bakehouse', name: '', signal: 'expanding', evidence: ctx.evidence }
  const prompts = [draftPrompt('Coldline Fleet', lead, ''), followupPrompt({ thread: 'cold', last: false, ordinal: 1, businessName: 'Coldline Fleet', lead, memoryBlock: '' }), followupPrompt({ thread: 'replied', last: true, ordinal: 2, businessName: 'Coldline Fleet', lead, bookingUrl: 'https://calendar.example/x', memoryBlock: '' })]
  for (const p of prompts) {
    const rules = p.replace(ctx.evidence, '').replace('Harbour Bakehouse', '').replace('Coldline Fleet', '')
    assert.doesNotMatch(rules, /posting|hire|hiring|funding|raise|round|opening|SaaS|agency|software|sales team|founder|CEO|manager/i)
    assert.match(p, /second production kitchen/)
    assert.match(p, /Hi there/)
    assert.match(p, /Never congratulate them on anything/)
  }
  // no checked evidence: the scan's own summary line is not shown either, so there is nothing to restate
  const bare = draftPrompt('Coldline Fleet', { ...lead, evidence: '' }, '')
  assert.doesNotMatch(bare, /expanding/)
})
