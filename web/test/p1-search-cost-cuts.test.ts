import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer, MAX_SEARCHES } from '../lib/search/buyer-research-agent.ts'
import { addStageUse, stageUsage } from '../lib/search/hermes-search.ts'
import type { DiscoverUsage } from '../lib/discover/agent.ts'

const url = 'https://buyer.example/team'
const quote = 'Buyer Offices operates an Oakville office for forty staff.'
const page = { url, title: 'Buyer Offices team', page_age: null, text: 'Buyer Offices. Dana Ruiz, Office Manager. dana.ruiz@buyer.example. ' + quote }
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: url, proof: 'listed', confidence: 'medium' } as CheckedLead
const record = { company: 'Buyer Offices', domain: 'buyer.example', person: 'Dana Ruiz', title: 'Office Manager', person_source_url: url, email: 'dana.ruiz@buyer.example', email_source_url: url, evidence_url: url, evidence_quote: quote, signal: quote, why: quote, competitive_relation: 'end_buyer', status: 'complete' }

test('the researcher is told to settle fit before hunting for a contact, and how many searches are left', async () => {
  const prompts: string[] = []
  let turns = 0
  await researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async () => [{ url, title: 'Buyer Offices team', text: null, page_age: null }], read: async u => u === url ? page : null, mx: async () => true, publish: () => {},
    ask: async prompt => { prompts.push(prompt); turns++; return turns === 1 ? { action: 'search', queries: ['Buyer Offices Oakville office manager'] } : turns === 2 ? { action: 'read', url } : { action: 'finish', record } },
  })
  assert.match(prompts[0], /Decide fit before looking for a contact/)
  assert.match(prompts[0], /same_category, close_substitute or outside_area, return finish now/)
  // an uncertain fit is never a reason to stop early: unknown still gets its research
  assert.doesNotMatch(prompts[0].match(/Decide fit before looking for a contact[^.]*\./)![0], /unknown/)
  assert.match(prompts[0], new RegExp(`\\nSEARCHES LEFT: ${MAX_SEARCHES}\\n`))
  assert.match(prompts[1], new RegExp(`\\nSEARCHES LEFT: ${MAX_SEARCHES - 1}\\n`), 'the count falls as searches are used')
})

test('a real buyer with a published contact is still found and confirmed (no quality loss)', async () => {
  let turns = 0
  const result = await researchBuyer(seed, { location: 'Oakville', offer: 'Office bakery catering', roles: ['Office Manager'] }, {
    search: async () => [], read: async u => u === url ? page : null, mx: async () => true, publish: () => {},
    ask: async () => ++turns === 1 ? { action: 'read', url } : { action: 'finish', record },
  })
  assert.equal(result.email, record.email); assert.equal(result.proof, 'confirmed')
})

test('each model request is counted under the step that made it', () => {
  const usage = { usd: 0, searches: 0, requests: 0 } as DiscoverUsage
  addStageUse(usage, 'buyer_research_turn', 0.025, 6000, 300)
  addStageUse(usage, 'buyer_research_turn', 0.03, 7000, 350)
  addStageUse(usage, 'buyer_candidates', 0.02, 5000, 200)
  assert.deepEqual(stageUsage(usage), {
    buyer_research_turn: { requests: 2, usd: 0.055, input_tokens: 13000, output_tokens: 650 },
    buyer_candidates: { requests: 1, usd: 0.02, input_tokens: 5000, output_tokens: 200 },
  })
  assert.deepEqual(stageUsage({ usd: 0 } as DiscoverUsage), {}, 'another search starts empty')
})

test('the send footer uses the business profile name once, and a postal address only when one is saved', async () => {
  const { composeBody, sendFooter } = await import('../lib/outreach/service.ts')
  const signed = 'Hi Maya,\n\nOpen to a quick chat?\n\nThanks,\nNorthstar Bookkeeping'
  const withAddress = composeBody(signed, { sender_name: 'Northstar Bookkeeping', postal_address: '1 Main St, Toronto ON M5V 1A1' }, 'URL')
  assert.equal(withAddress, signed + '\n\n--\n1 Main St, Toronto ON M5V 1A1\n\nIf you would rather not get emails like this, unsubscribe here: URL\n')
  assert.equal(withAddress.match(/Northstar Bookkeeping/g)!.length, 1, 'the name is not repeated under the signature')
  const noAddress = composeBody(signed, { sender_name: 'Northstar Bookkeeping', postal_address: '' }, 'URL')
  assert.equal(noAddress, signed + '\n\nIf you would rather not get emails like this, unsubscribe here: URL\n')
  // an unsigned body (a follow-up closing "Thanks,") still gets the name
  assert.match(composeBody('Hello.\n\nThanks,', { sender_name: 'Northstar Bookkeeping', postal_address: '' }, 'URL'), /Thanks,\n\n--\nNorthstar Bookkeeping\n\nIf you/)
  assert.doesNotMatch(sendFooter(signed, { sender_name: 'Northstar Bookkeeping', postal_address: '' })!, /Dazl QA Test|123 Test St/)
})

test('the sending identity takes its name from the business profile, never an old settings value', async () => {
  const Database = (await import('better-sqlite3')).default
  const { getSettings, storedSettings } = await import('../lib/outreach/service.ts')
  const db = new Database(':memory:')
  db.exec("CREATE TABLE users (id TEXT PRIMARY KEY, business_name TEXT); CREATE TABLE outreach_settings (tenant_id TEXT PRIMARY KEY, sender_name TEXT, postal_address TEXT, booking_url TEXT)")
  db.prepare('INSERT INTO users VALUES (?, ?)').run('t1', 'Oakville Bread Co')
  db.prepare('INSERT INTO users VALUES (?, ?)').run('t2', '')
  for (const t of ['t1', 't2']) db.prepare('INSERT INTO outreach_settings VALUES (?, ?, ?, NULL)').run(t, 'Dazl QA Test', '123 Test St, Oakville, ON L6H 0A1, Canada')
  assert.equal(getSettings(db, 't1')!.sender_name, 'Oakville Bread Co')
  assert.equal(storedSettings(db, 't1')!.sender_name, 'Dazl QA Test', 'the stored form value is untouched')
  assert.equal(getSettings(db, 't2')!.sender_name, 'Dazl QA Test', 'no business profile name: the saved name stands')
  assert.equal(getSettings(db, 'none'), undefined)
})
