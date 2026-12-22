import { test } from 'node:test'
import assert from 'node:assert/strict'
import { feedbackCode, presetsFor, rejectReason } from '../app/app/leads/reject-reasons.ts'
import { rejectOne } from '../app/app/leads/leads-bulk.ts'

// #754: anonymized founder-search and staging leads from discover-posting-validity.test.ts and people-company-tie-1037.test.ts.
const researchLead = { company: 'Northwind', signal: 'Northwind is hiring a GTM Account Executive for KYC Solutions', name: '', contact: null, event_date: null }

test('#754 reason choices only offer person and event feedback when the lead supports them', () => {
  const options = presetsFor(researchLead).map(p => p.label)
  assert.ok(options.includes('Wrong industry'))
  assert.ok(options.includes('Not useful'))
  assert.ok(!options.includes('Wrong person'))
  assert.ok(!options.includes('Wrong timing'))
  const named = presetsFor({ company: 'Garage', name: 'Casey Flynn', contact: null, event_date: null }).map(p => p.label)
  assert.ok(named.includes('Wrong person'))
  const dated = presetsFor({ ...researchLead, event_date: '2026-10-09' }).map(p => p.label)
  assert.ok(dated.includes('Wrong timing'))
})

test('#754 bulk rejection sends the selected account reason to the existing quarantine route', async () => {
  const requests: { url: string; method: string | undefined; body: unknown }[] = []
  const request: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) })
    return new Response(JSON.stringify({ quarantined: true }), { status: 200 })
  }
  const label = 'Not useful'
  const result = await rejectOne('a'.repeat(24), rejectReason(label), request, feedbackCode(label))
  assert.deepEqual(result, { ok: true, state: 'done', text: 'Rejected' })
  assert.deepEqual(requests, [{ url: `/api/leads/${'a'.repeat(24)}/quarantine`, method: 'POST', body: { reason: 'Rejected: Not useful', feedback_reason: 'not_useful' } }])
})
