// Intent (DAZL-17 part one-search-path): the rules of #2377, #2379 and #2382 reach the search path live searches run, not only the
// API-key loop in lib/discover. A request that asks for none of them is asked exactly as before.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { requestRules } from '../lib/discover/request-rules.ts'
import { hiringRolePlan, HIRING_CONTACT_RULE } from '../lib/discover/hiring-role-plan.ts'
import { NEW_LEADER_SIGN_RULE } from '../lib/discover/new-leader-plan.ts'
import { companyEventDayPlan } from '../lib/discover/company-event-plan.ts'

const url = 'https://buyer.example/news'
const quote = 'Buyer Offices operates an Oakville office for forty staff.'
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: url, proof: 'listed', confidence: 'medium' } as CheckedLead

async function firstPrompt(brief: string): Promise<string> {
  const prompts: string[] = []
  await researchBuyer(seed, { location: 'Oakville', offer: 'Office catering', roles: ['Office Manager'], brief }, {
    search: async () => [], read: async () => null, mx: async () => true, publish: () => {},
    ask: async prompt => { prompts.push(prompt); return { action: 'finish', record: null } },
  }).catch(() => {})
  assert.ok(prompts.length > 0, 'the research turn asked the model')
  return prompts[0]
}

test('a hiring request gives the research turn the role and contact rules', async () => {
  const prompt = await firstPrompt('companies hiring an office manager in Oakville')
  assert.ok(prompt.includes(hiringRolePlan()))
  assert.ok(prompt.includes(HIRING_CONTACT_RULE))
})

test('a new-leader request gives the research turn the appointment rule', async () => {
  assert.ok((await firstPrompt('companies that just appointed a new head of operations')).includes(NEW_LEADER_SIGN_RULE))
})

test('a funding request gives the research turn the event day rule, without event_kind', async () => {
  const prompt = await firstPrompt('companies that raised a funding round this quarter')
  assert.ok(prompt.includes(companyEventDayPlan()))
  assert.ok(!prompt.includes('event_kind'))
})

test('a plain local request adds nothing', async () => {
  assert.ok(!(await firstPrompt('dental practices in Oakville')).includes('REQUEST RULES'))
  assert.equal(requestRules('dental practices in Oakville', null, { eventKind: true }), '')
})
