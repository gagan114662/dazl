import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer, runsThePlace } from '../lib/search/buyer-research-agent.ts'

test('only a result title that states a running-the-place role proposes a person, with the role as printed', () => {
  assert.deepEqual(runsThePlace('Robin Vale - Owner - Harbour Hall | LinkedIn'), { name: 'Robin Vale', role: 'Owner' })
  assert.deepEqual(runsThePlace('Robin Vale – General Manager at Harbour Hall | LinkedIn'), { name: 'Robin Vale', role: 'General Manager' })
  assert.deepEqual(runsThePlace('Robin Vale, MBA - Founder & CEO - Harbour Hall'), { name: 'Robin Vale', role: 'Founder & CEO' })
  for (const title of ['Robin Vale - Harbour Hall | LinkedIn', 'Robin Vale - Server - Harbour Hall | LinkedIn', 'Robin Vale - Executive Assistant to the Owner - Harbour Hall | LinkedIn', 'Robin Vale - Former Owner - Harbour Hall | LinkedIn',
    'Harbour Hall | LinkedIn', 'harbour hall team - Owner - Harbour Hall', 'Robin Vale - Assistant General Manager - Harbour Hall'])
    assert.equal(runsThePlace(title), null, title)
})

const home = 'https://harbourhall.example/', said = 'Harbour Hall hosts corporate events in Oakville.'
const seed = { company: 'Harbour Hall', domain: null, person: null, title: null, email: null, signal: said, why: said, evidence_url: home, proof: 'listed', confidence: 'medium' } as CheckedLead
const nobody = { company: 'Harbour Hall', domain: 'harbourhall.example', person: null, title: null, person_source_url: null, email: null, email_source_url: null, evidence_url: home, evidence_quote: said, signal: said, why: said, competitive_relation: 'end_buyer', status: 'not_publicly_found' }
const profile = (title: string, slug = 'robin-vale') => ({ url: 'https://ca.linkedin.com/in/' + slug, title, search_title: title, text: null, page_age: null })
const run = (results: unknown[]) => { const asked: string[][] = []; let turns = 0; return researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Events Manager'] }, {
  search: async q => { asked.push(q); return results as never }, mx: async () => true, publish: () => {}, ask: async () => { turns++; return { action: 'finish', record: nobody } },
  read: async u => u === home ? { url: home, title: 'Harbour Hall', page_age: null, text: 'Harbour Hall. ' + said } : null,
}).then(lead => ({ lead, asked, turns })) }

test('a company with nobody named gets one free search for who runs it, and the person a matching profile states', async () => {
  const got = await run([profile('Robin Vale - Owner - Harbour Hall | LinkedIn')])
  assert.equal(got.asked.length, 1); assert.match(got.asked[0][0], /site:linkedin\.com\/in "Harbour Hall" owner/)
  assert.equal(got.turns, 1, 'no extra model turn')
  assert.equal(got.lead.person, 'Robin Vale'); assert.equal(got.lead.title, 'Owner'); assert.equal(got.lead.linkedin_url, 'https://ca.linkedin.com/in/robin-vale')
  assert.equal(got.lead.contact_research?.reason, 'linkedin_only_no_verified_work_email')
})

test('a profile at another employer, with no role, or of an assistant leaves the company with nobody', async () => {
  for (const title of ['Robin Vale - Owner - Other Hall | LinkedIn', 'Robin Vale - Harbour Hall | LinkedIn', 'Robin Vale - Executive Assistant - Harbour Hall | LinkedIn']) {
    const got = await run([profile(title)])
    assert.equal(got.lead.person ?? null, null, title); assert.equal(got.lead.linkedin_url ?? null, null, title)
  }
  assert.equal((await run([])).lead.person ?? null, null)
})
