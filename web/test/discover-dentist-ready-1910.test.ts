import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { discoverApprove, discoverContact, discoverSources, discoverState, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'

const source = 'https://cedar.example/team'
const today = new Date().toISOString().slice(0, 10)
// 4fb339bc (#2197): READY needs a fit grade, a specific reason and an address verified on its source page
// (PAGE_PROVEN_EMAIL_LABEL); a bare "published on a public page" row is no longer a verified address.
const lead = (mailbox: string) => ({
  source_kind: 'discover',
  event_date: today,
  company_domain: 'cedar.example',
  fit: 4,
  why: 'Cedar Dental lists three dentists and is opening a second clinic this spring.',
  enrichments: [
    { kind: 'person', connector: 'discover', value: 'Dana Ruiz, Dentist', source_url: source },
    { kind: 'email', connector: 'discover', value: `${mailbox}@cedar.example`, source_url: source, label: PAGE_PROVEN_EMAIL_LABEL },
    acceptedMailbox(`${mailbox}@cedar.example`),
  ],
})

for (const mailbox of ['drruiz', 'dr.ruiz', 'dr_ruiz', 'dr-ruiz']) {
  test(`#1910: an accepted ${mailbox} address makes the named dentist Ready`, () => {
    const row = lead(mailbox)
    assert.equal(discoverState(row), 'ready_email')
    assert.deepEqual(discoverApprove(row), { ok: true })
    assert.deepEqual(discoverContact(row)?.email, { address: `${mailbox}@cedar.example`, source })
    assert.equal(discoverSources(row).find(item => item.field === 'email')?.url, source)
  })
}

for (const mailbox of ['drmorgan', 'info', 'office', 'reception']) {
  test(`#1910: ${mailbox} stays out of the named dentist's Ready contact`, () => {
    const row = lead(mailbox)
    assert.equal(discoverState(row), 'no_contact')
    assert.equal(discoverApprove(row).ok, false)
    assert.equal(discoverContact(row)?.email, null)
  })
}

test('#1910: a practice manager cannot use a same-surname doctor mailbox', () => {
  const row = lead('drruiz')
  row.enrichments[0].value = 'Dana Ruiz, Practice Manager'
  assert.equal(discoverState(row), 'no_contact')
  assert.equal(discoverApprove(row).ok, false)
})
