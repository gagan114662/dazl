// #2084, #2257: a search reads which kinds of buying signal its request asks for with the planner's model, in any language, and those
// kinds pick the rules its research turn is given. A kind counts only when the model copies the request's own words that ask for it.
// The answers are the planner's real signal_kinds answers (fixtures/request-reading/planner-answers.json). No network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import type { CheckedLead } from '../lib/discover/check.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import { modelReading, REQUEST_KINDS, type RequestReading } from '../lib/discover/request-reading.ts'
import { researchBrief } from '../lib/scan/brief-parts.ts'
import { hiringRolePlan, HIRING_CONTACT_RULE } from '../lib/discover/hiring-role-plan.ts'
import { NEW_LEADER_SIGN_RULE } from '../lib/discover/new-leader-plan.ts'
import { companyEventDayPlan } from '../lib/discover/company-event-plan.ts'

interface Answer { query: string; reviewed?: { signals: string[]; exclude: string[] }; signal_kinds: Record<string, string | null> }
const answers = (JSON.parse(readFileSync(new URL('./fixtures/request-reading/planner-answers.json', import.meta.url), 'utf8')) as { answers: Record<string, Answer> }).answers
const answer = (id: string) => { const a = answers[id]; assert.ok(a, `recorded answer ${id}`); return a }
const kindsOf = (r: RequestReading | null) => r ? REQUEST_KINDS.filter(k => r[k]) : null

const url = 'https://buyer.example/news'
const quote = 'Buyer Offices operates an office for forty staff.'
const seed = { company: 'Buyer Offices', domain: null, person: null, title: null, email: null, signal: quote, why: quote, evidence_url: url, proof: 'listed', confidence: 'medium' } as CheckedLead

async function researchPrompt(brief: string, reading?: RequestReading): Promise<string> {
  const prompts: string[] = []
  await researchBuyer(seed, { location: null, offer: 'Office software', roles: ['Office Manager'], brief }, {
    search: async () => [], read: async () => null, mx: async () => true, publish: () => {}, ...(reading ? { reading } : {}),
    ask: async prompt => { prompts.push(prompt); return { action: 'finish', record: null } },
  }).catch(() => {})
  assert.ok(prompts.length > 0, 'the research turn asked the model')
  return prompts[0]
}

test('#2084 a request in another language that the planner reads as hiring, an appointment or an event gives research those rules', async () => {
  for (const [id, rules] of [
    ['de-berlin-ecommerce-marketing-hiring', [hiringRolePlan(), HIRING_CONTACT_RULE]],
    // "Einstellungsstopp aufgehoben", a wording #2084 names.
    ['de-freeze-lifted', [hiringRolePlan(), HIRING_CONTACT_RULE]],
    ['es-sydney-logistics-new-leader', [NEW_LEADER_SIGN_RULE]],
    ['ja-singapore-restaurants-new-outlets', [companyEventDayPlan()]],
  ] as const) {
    const { query, signal_kinds } = answer(id)
    const prompt = await researchPrompt(query, modelReading(signal_kinds, query)!)
    for (const rule of rules) assert.ok(prompt.includes(rule), `${id}: ${rule.slice(0, 40)}`)
    assert.ok(!(await researchPrompt(query)).includes('REQUEST RULES'), `${id}: the grammar alone reads no kind in it`)
  }
})

test('a kind whose words are not in the request counts for nothing, so the model cannot add a kind the request does not state', () => {
  const { query, signal_kinds } = answer('de-toronto-dental-expanding')
  assert.deepEqual(kindsOf(modelReading(signal_kinds, query)), ['company_event'])
  // The same answer with a hiring quote the request never says.
  assert.deepEqual(kindsOf(modelReading({ ...signal_kinds, hiring: 'die Zahnarzthelfer einstellen' }, query)), ['company_event'])
  assert.deepEqual(kindsOf(modelReading({ ...signal_kinds, hiring: '' }, query)), ['company_event'], 'empty words are no quote')
})

test('a reviewed signal the planner quotes counts, and words from the reviewed exclusions never do', () => {
  const { query, reviewed, signal_kinds } = answer('de-reviewed-signal-and-exclusion')
  const brief = researchBrief(query, reviewed)
  assert.deepEqual(kindsOf(modelReading(signal_kinds, brief)), ['hiring'])
  // The same answer quoting the exclusion ("Ketten, die neue Filialen eröffnen") as an event.
  assert.deepEqual(kindsOf(modelReading({ ...signal_kinds, company_event: 'neue Filialen eröffnen' }, brief)), ['hiring'])
})

test('a plan without signal_kinds in the asked shape gives no reading, so the search keeps the grammar\'s', () => {
  const { query, signal_kinds } = answer('de-toronto-dental-expanding')
  const missingOne = Object.fromEntries(Object.entries(signal_kinds).filter(([kind]) => kind !== 'hiring'))
  for (const kinds of [undefined, null, 'company_event', [signal_kinds.company_event], missingOne, { ...signal_kinds, hiring: true }])
    assert.equal(modelReading(kinds, query), null, JSON.stringify(kinds))
})
