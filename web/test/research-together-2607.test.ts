// #2607: on dazl.ai a list search of 40 companies at five at a time kept the model gateway's eight slots about half busy, and each
// company waited for its fit answer before asking its qualify question, though both read only the page it was found on. With a
// slot free the qualify question is asked beside the fit question; the company ends with the same lead it would have had asking
// them one after another.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { CheckedLead } from '../lib/discover/check.ts'
import type { ResearchDeps } from '../lib/search/buyer-research-agent.ts'
import { CONTRACT, gatewayEnv, withEnv, world } from './helpers/search-budget-world.ts'
gatewayEnv()
const { researchBuyer } = await import('../lib/search/buyer-research-agent.ts')
const { runHermesDiscovery, GATEWAY_SLOTS } = await import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')
const { withChatgptTest, CODEX_MODEL } = await import('../lib/llm/chatgpt-test.ts')
const { isShown } = await import('../lib/discover/check.ts')

const listing = 'https://officelist.example/oakville'
const site = 'harbouroffices.example'
const said = 'Harbour Offices runs a forty person office in Oakville and hosts weekly staff breakfasts.'
const context = { location: 'Oakville, Ontario, Canada', offer: 'Wholesale bread and pastries', roles: ['Office Manager'], customer_kinds: ['offices'] }
const seed = (domain: string | null = null) => ({ company: 'Harbour Offices', domain, person: null, title: null, email: null, signal: said, why: said, evidence_url: listing, proof: 'listed', confidence: 'medium' } as CheckedLead)
const record = { company: 'Harbour Offices', domain: null, person: null, title: null, person_source_url: null, email: null, email_source_url: null, evidence_url: listing, evidence_quote: said, signal: said, why: said, competitive_relation: 'end_buyer', status: 'not_publicly_found' }
const fitRecord = (r: Record<string, unknown>) => ({ action: 'finish', queries: null, url: null, domain: null, record: { competitive_relation: null, located_in: null, area: null, primary_business_quote: null, ...r } })
const match = { sells: 'office work', sells_to: 'businesses', verdict: 'MATCH', score: 90, deciding_quote: said }
// An answer arrives some turns of the event loop later (one unless given), as a model's does.
const later = <T>(value: () => T, turns = 1): Promise<T> => new Promise<T>((resolve, reject) => setImmediate(() => {
  if (turns > 1) later(value, turns - 1).then(resolve, reject)
  else try { resolve(value()) } catch (e) { reject(e) }
}))

// One company researched with the given fit and qualify answers. events: each question as it was asked and answered, in order,
// then done or failed. fit: the fit answer, or the error the fit question fails with; site: the error the look at its own website
// fails with; fitTurns and qualifyTurns: how many turns of the event loop each answer takes.
function research(o: { fit: Record<string, unknown> | Error; qualify?: (prompt: string) => unknown; spare?: () => boolean; pages?: Record<string, string>; domain?: string | null; outOfBudget?: ResearchDeps['outOfBudget']; site?: Error; fitTurns?: number; qualifyTurns?: number; events?: string[] }) {
  const events = o.events ?? [], qualifyPrompts: string[] = []
  let turns = 0
  const pages = o.pages ?? { [listing]: said }
  const lead = researchBuyer(seed(o.domain ?? null), context, {
    search: async () => [], mx: async () => true,
    read: async u => u in pages ? { url: u, title: 'Harbour Offices', page_age: null, text: pages[u] } : null,
    publish: () => {},
    ask: async () => { turns++; events.push('turn'); return { action: 'finish', record } },
    fitCheck: async (prompt: string) => {
      const kind = prompt.startsWith('Decide two things') ? 'fit' : 'site'
      events.push(kind + ' asked')
      return later(() => {
        events.push(kind + ' answered')
        if (kind === 'fit' && o.fit instanceof Error) throw o.fit
        if (kind === 'site' && o.site) throw o.site
        return kind === 'fit' ? o.fit : fitRecord({ area: 'in_named_place', located_in: 'Oakville', primary_business_quote: pages[`https://${site}/`] })
      }, kind === 'fit' ? o.fitTurns : 1)
    },
    qualify: async (prompt: string) => {
      qualifyPrompts.push(prompt)
      events.push('qualify asked')
      return later(() => { events.push('qualify answered'); return (o.qualify ?? (() => match))(prompt) }, o.qualifyTurns)
    },
    ...(o.spare ? { spare: o.spare } : {}),
    ...(o.outOfBudget ? { outOfBudget: o.outOfBudget } : {}),
  })
  return lead.then(lead => { events.push('done'); return { lead, events, turns, qualifyPrompts } }, e => { events.push('failed'); throw e })
}
const pagesIn = (prompt: string) => (JSON.parse(prompt.split('\nPAGES: ')[1]) as { url: string }[]).map(p => p.url)
const inBuyer = fitRecord({ competitive_relation: 'end_buyer', area: 'in_named_place', located_in: 'Oakville' })

test('#2607 with a slot free the qualify question goes out beside the fit question, and the company ends with the same lead', async () => {
  const together = await research({ fit: inBuyer, spare: () => true })
  assert.deepEqual(together.events.slice(0, 3), ['fit asked', 'qualify asked', 'fit answered'])
  for (const spare of [() => false, undefined]) {
    const inTurn = await research({ fit: inBuyer, spare })
    assert.deepEqual(inTurn.events.slice(0, 3), ['fit asked', 'fit answered', 'qualify asked'], 'without a slot free it waits for the fit answer')
    assert.deepEqual(together.lead, inTurn.lead)
    assert.deepEqual(together.qualifyPrompts, inTurn.qualifyPrompts)
  }
  assert.equal(together.turns, 1)
  assert.equal(together.lead.proof, 'confirmed')
  assert.deepEqual([together.lead.qualification?.verdict, together.lead.qualification?.score], ['MATCH', 90])
  // #2609's second question, on the offer alone, still follows the first one's answer.
  assert.equal(together.qualifyPrompts.length, 2)
  assert.ok(together.events.indexOf('qualify answered') < together.events.lastIndexOf('qualify asked'))
})

test('#2607 a company the fit answer rules out ends on it: the qualify question out is answered first, and none follows it', async () => {
  const competes = fitRecord({ competitive_relation: 'same_category', primary_business_quote: said })
  const inTurn = await research({ fit: competes, spare: () => false })
  const together = await research({ fit: competes, spare: () => true })
  assert.deepEqual(inTurn.qualifyPrompts, [], 'asked one after another, a company ruled out is never qualified')
  assert.equal(together.turns, 0)
  assert.equal(together.lead.qualification, undefined)
  assert.equal(together.lead.contact_research?.reason, inTurn.lead.contact_research?.reason)
  assert.notEqual(together.lead.proof, 'confirmed')
  assert.deepEqual(together.events, ['fit asked', 'qualify asked', 'fit answered', 'qualify answered', 'done'])
  // A graded answer that passes before the fit answer arrives asks nothing more until the fit answer is in.
  const gradedFirst = await research({ fit: competes, spare: () => true, fitTurns: 3 })
  assert.deepEqual(gradedFirst.events, ['fit asked', 'qualify asked', 'qualify answered', 'fit answered', 'done'])
  assert.equal(gradedFirst.qualifyPrompts.length, 1)
  assert.equal(gradedFirst.lead.contact_research?.reason, inTurn.lead.contact_research?.reason)
})

test('#2607 a failure in a qualify answer that is not read is never lost', async () => {
  const competes = fitRecord({ competitive_relation: 'same_category', primary_business_quote: said })
  const fail = (message: string) => () => { throw new Error(message) }
  // The search's spending limit refused it: the search hears of it, and the company still ends on its fit answer.
  const heard: unknown[] = []
  const refused = await research({ fit: competes, spare: () => true, qualify: fail('spend_refused:scan_spend_cap'), outOfBudget: e => { heard.push(e); return true } })
  assert.deepEqual(heard.map(e => (e as Error).message), ['spend_refused:scan_spend_cap'])
  assert.equal(refused.lead.contact_research?.reason, (await research({ fit: competes })).lead.contact_research?.reason)
  // Any other failure (a charge that could not be read back) fails the company, as it does for a question asked in turn.
  await assert.rejects(research({ fit: competes, spare: () => true, qualify: fail('accounting_uncertain'), outOfBudget: () => false }), /accounting_uncertain/)
  await assert.rejects(research({ fit: competes, spare: () => true, qualify: fail('accounting_uncertain') }), /accounting_uncertain/)
})

test('#2607 a fit question or website look that fails waits for the qualify question out, and an unreadable fit answer changes nothing', async () => {
  // A spending refusal of the fit question stops the company as before, once the qualify question beside it is answered.
  const refusal = new Error('spend_refused:scan_spend_cap')
  const events: string[] = []
  await assert.rejects(research({ fit: refusal, spare: () => true, qualifyTurns: 2, events }), /spend_refused/)
  assert.deepEqual(events, ['fit asked', 'qualify asked', 'fit answered', 'qualify answered', 'failed'])
  // The same when the look at its own website fails.
  const pages = { [listing]: said.replace('in Oakville', 'in Burlington') + ' Visit us at 12 Main Street, Burlington.', [`https://${site}/`]: 'Harbour Offices runs its main office in Oakville, Ontario for forty staff.' }
  const away = fitRecord({ competitive_relation: 'end_buyer', area: 'elsewhere', located_in: 'Burlington' })
  const looked: string[] = []
  await assert.rejects(research({ fit: away, site: refusal, pages, domain: site, spare: () => true, qualifyTurns: 6, events: looked }), /spend_refused/)
  assert.deepEqual(looked, ['fit asked', 'qualify asked', 'fit answered', 'site asked', 'site answered', 'qualify answered', 'failed'])
  // A spending refusal in the qualify answer reaches the search even when the fit question failed some other way.
  const heard: unknown[] = []
  await assert.rejects(research({ fit: new Error('accounting_uncertain'), spare: () => true, qualify: () => { throw refusal }, outOfBudget: e => { heard.push(e); return true } }), /accounting_uncertain/)
  assert.deepEqual(heard, [refusal])
  // An unreadable fit answer leaves the question unanswered: the early qualify answer is the one read, and the lead is the same.
  const unreadable = new Error('model_response_invalid')
  const together = await research({ fit: unreadable, spare: () => true }), inTurn = await research({ fit: unreadable, spare: () => false })
  assert.deepEqual(together.events.slice(0, 3), ['fit asked', 'qualify asked', 'fit answered'])
  assert.deepEqual(together.lead, inTurn.lead)
  assert.deepEqual([together.lead.proof, together.lead.qualification?.score, together.turns], ['confirmed', 90, 1])
})

test('#2607 when the look at its own website opens another of its pages, the company is qualified again on both', async () => {
  // Found on a listing that places it in another town; its own front page says it runs an office in the place searched.
  const front = 'Harbour Offices runs its main office in Oakville, Ontario for forty staff.'
  const pages = { [listing]: said.replace('in Oakville', 'in Burlington') + ' Visit us at 12 Main Street, Burlington.', [`https://${site}/`]: front }
  const away = fitRecord({ competitive_relation: 'end_buyer', area: 'elsewhere', located_in: 'Burlington' })
  // Graded on the listing alone the company is unsure; with its own front page it is a match.
  const qualify = (prompt: string) => pagesIn(prompt).length > 1 ? { ...match, deciding_quote: front } : { ...match, verdict: 'UNSURE', score: 40, deciding_quote: pages[listing].split(' Visit')[0] }
  const inTurn = await research({ fit: away, qualify, pages, domain: site, spare: () => false })
  const together = await research({ fit: away, qualify, pages, domain: site, spare: () => true })
  assert.ok(together.events.includes('site asked'), 'the company\'s own website was looked at')
  assert.deepEqual(pagesIn(together.qualifyPrompts[0]), [listing], 'the question asked beside the fit question read the listing alone')
  assert.deepEqual(together.qualifyPrompts.slice(1).map(pagesIn), inTurn.qualifyPrompts.map(pagesIn))
  assert.deepEqual(inTurn.qualifyPrompts.map(pagesIn)[0], [listing, `https://${site}/`])
  assert.deepEqual([together.lead.qualification?.verdict, together.lead.qualification?.score], ['MATCH', 90])
  assert.deepEqual(together.lead, inTurn.lead)
  assert.equal(together.turns, 1)
})

test('#2607 in a search a qualify question is asked early only into a slot the gateway would leave idle', async () => {
  const real = globalThis.fetch
  const parallel = 10
  // Every fit and qualify question is held, as behind a busy gateway, until two more companies have asked their fit question than
  // could each have asked a qualify question beside it into the gateway's slots. A search that never asks that many would wait for
  // ever: after twenty seconds they are let go and it fails below.
  const enough = GATEWAY_SLOTS / 2 + 2
  const fitAsked = new Set<string>(), early: string[] = []
  let release!: () => void, released = false, byTimer = false
  const held = new Promise<void>(resolve => { release = () => { released = true; resolve() } })
  const fallback = setTimeout(() => { byTimer = true; release() }, 20_000)
  const w = world({ companies: parallel, flatPlan: true })
  const answer = (value: unknown) => Response.json({ text: JSON.stringify(value), model: CODEX_MODEL, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({ ...CONTRACT, codex_test: true, qualify: 'v1' })
    const b = u.hostname === 'hermes.fixture.test' ? JSON.parse(String(init?.body)) as { prompt: string; response_kind: string } : null
    const company = b?.prompt.includes('\nORGANISATION: ') ? JSON.parse(b.prompt.split('\nORGANISATION: ')[1].split('\n')[0]) as string : null
    if (company && b!.prompt.startsWith('Decide two things')) {
      fitAsked.add(company)
      if (fitAsked.size === enough) release()
      await held
      return answer(fitRecord({ competitive_relation: 'end_buyer', area: 'not_stated' }))
    }
    if (company && b!.response_kind === 'buyer_qualify') {
      if (!released) early.push(company)
      await held
      return answer({ ...match, deciding_quote: `${company} operates an Oakville office for forty staff.` })
    }
    return w.fetch(input as string, init)
  }) as typeof fetch
  try {
    const r = await withEnv({ DAZL_BUYER_FIT_CHECK: undefined, DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_RESEARCH_PARALLEL: String(parallel) }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(byTimer, false, `${enough} companies asked their fit question before any was answered`)
    // A company asks early only while fewer than GATEWAY_SLOTS questions are out, and each that did has its fit question out too.
    assert.ok(early.length >= 1, 'some companies asked their qualify question beside their fit question')
    assert.ok(early.length <= GATEWAY_SLOTS / 2, `${early.length} companies asked their qualify question while every question was held`)
    const proven = r.leads.filter(l => l.proof === 'confirmed' && isShown(l))
    assert.equal(proven.length, parallel, 'every company is a proven lead')
    assert.deepEqual(proven.map(l => [l.qualification?.verdict, l.qualification?.score]), proven.map(() => ['MATCH', 90]), 'every company was qualified')
  } finally { clearTimeout(fallback); globalThis.fetch = real }
})

test('#2607 once a fit answer rules a company out, the search asks no more qualify questions early', async () => {
  const real = globalThis.fetch
  const companies = 6, parallel = 2
  // The first company to ask its fit question is ruled out by it, as a rival; every other one is a buyer. A fit answer takes twenty
  // turns of the event loop, longer than a qualify question asked beside it takes to arrive.
  const fitOrder: string[] = [], fitAnswered = new Set<string>(), early = new Set<string>()
  const w = world({ companies, flatPlan: true })
  const answer = (value: unknown) => Response.json({ text: JSON.stringify(value), model: CODEX_MODEL, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({ ...CONTRACT, codex_test: true, qualify: 'v1' })
    const b = u.hostname === 'hermes.fixture.test' ? JSON.parse(String(init?.body)) as { prompt: string; response_kind: string } : null
    const company = b?.prompt.includes('\nORGANISATION: ') ? JSON.parse(b.prompt.split('\nORGANISATION: ')[1].split('\n')[0]) as string : null
    const own = `${company} operates an Oakville office for forty staff.`
    if (company && b!.prompt.startsWith('Decide two things')) {
      fitOrder.push(company)
      await later(() => fitAnswered.add(company), 20)
      return answer(fitRecord(fitOrder[0] === company ? { competitive_relation: 'same_category', primary_business_quote: own } : { competitive_relation: 'end_buyer', area: 'not_stated' }))
    }
    if (company && b!.response_kind === 'buyer_qualify') {
      if (!fitAnswered.has(company)) early.add(company)
      return answer({ ...match, deciding_quote: own })
    }
    return w.fetch(input as string, init)
  }) as typeof fetch
  try {
    const r = await withEnv({ DAZL_BUYER_FIT_CHECK: undefined, DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_RESEARCH_PARALLEL: String(parallel) }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(fitOrder.length, companies, 'every company was researched')
    assert.ok(early.has(fitOrder[0]), 'the company ruled out had asked its qualify question early')
    assert.deepEqual([...early].filter(c => !fitOrder.slice(0, parallel).includes(c)), [], 'no company started after it asked early')
    assert.equal(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).length, companies - 1, 'every other company is a proven lead')
  } finally { globalThis.fetch = real }
})

test('#2607 spending refusal is heard before a slow fit answer completes', async () => {
  const events: string[] = []
  await research({ fit: fitRecord({ competitive_relation: 'same_category', primary_business_quote: said }), spare: () => true, fitTurns: 12, qualifyTurns: 1, events,
    qualify: () => { throw new Error('spend_refused:scan_spend_cap') },
    outOfBudget: () => { events.push('budget stop'); return true },
  })
  assert.ok(events.includes('qualify answered'))
  assert.ok(events.includes('fit answered'))
  assert.ok(events.indexOf('budget stop') < events.indexOf('fit answered'), JSON.stringify(events))
})

test('#2607 concurrent fit exclusions spend at most one speculative qualify question', async () => {
  const real = globalThis.fetch
  const companies = 6, parallel = 5
  // The first company to ask its fit question is ruled out by it, as a rival; every other one is a buyer. A fit answer takes twenty
  // turns of the event loop, longer than a qualify question asked beside it takes to arrive.
  const fitOrder: string[] = [], fitAnswered = new Set<string>(), early = new Set<string>()
  const w = world({ companies, flatPlan: true })
  const answer = (value: unknown) => Response.json({ text: JSON.stringify(value), model: CODEX_MODEL, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({ ...CONTRACT, codex_test: true, qualify: 'v1' })
    const b = u.hostname === 'hermes.fixture.test' ? JSON.parse(String(init?.body)) as { prompt: string; response_kind: string } : null
    const company = b?.prompt.includes('\nORGANISATION: ') ? JSON.parse(b.prompt.split('\nORGANISATION: ')[1].split('\n')[0]) as string : null
    const own = `${company} operates an Oakville office for forty staff.`
    if (company && b!.prompt.startsWith('Decide two things')) {
      fitOrder.push(company)
      await later(() => fitAnswered.add(company), 20)
      return answer(fitRecord({ competitive_relation: 'same_category', primary_business_quote: own }))
    }
    if (company && b!.response_kind === 'buyer_qualify') {
      if (!fitAnswered.has(company)) early.add(company)
      return answer({ ...match, deciding_quote: own })
    }
    return w.fetch(input as string, init)
  }) as typeof fetch
  try {
    const r = await withEnv({ DAZL_BUYER_FIT_CHECK: undefined, DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_RESEARCH_PARALLEL: String(parallel) }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(fitOrder.length, companies, 'every company was researched')
    assert.ok(early.has(fitOrder[0]), 'the company ruled out had asked its qualify question early')
    assert.equal(early.size, 1, 'the initial concurrent group reserves only one speculative question before its fit outcomes')
    assert.equal(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).length, 0, 'every rival is excluded without changing the result')
  } finally { globalThis.fetch = real }
})

test('#2607 with no company ruled out, later companies in the search still ask their qualify question early', async () => {
  const real = globalThis.fetch
  const companies = 6, parallel = 2
  // Every company is a buyer. A fit answer takes twenty turns of the event loop, longer than a qualify question asked beside it
  // takes to arrive.
  const fitOrder: string[] = [], fitAnswered = new Set<string>(), early = new Set<string>()
  const w = world({ companies, flatPlan: true })
  const answer = (value: unknown) => Response.json({ text: JSON.stringify(value), model: CODEX_MODEL, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({ ...CONTRACT, codex_test: true, qualify: 'v1' })
    const b = u.hostname === 'hermes.fixture.test' ? JSON.parse(String(init?.body)) as { prompt: string; response_kind: string } : null
    const company = b?.prompt.includes('\nORGANISATION: ') ? JSON.parse(b.prompt.split('\nORGANISATION: ')[1].split('\n')[0]) as string : null
    const own = `${company} operates an Oakville office for forty staff.`
    if (company && b!.prompt.startsWith('Decide two things')) {
      fitOrder.push(company)
      await later(() => fitAnswered.add(company), 20)
      return answer(fitRecord({ competitive_relation: 'end_buyer', area: 'not_stated' }))
    }
    if (company && b!.response_kind === 'buyer_qualify') {
      if (!fitAnswered.has(company)) early.add(company)
      return answer({ ...match, deciding_quote: own })
    }
    return w.fetch(input as string, init)
  }) as typeof fetch
  try {
    const r = await withEnv({ DAZL_BUYER_FIT_CHECK: undefined, DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_RESEARCH_PARALLEL: String(parallel) }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(fitOrder.length, companies, 'every company was researched')
    assert.ok(early.has(fitOrder[0]), 'the first company asks early')
    assert.ok(early.size > 1, 'later companies ask early too')
    assert.equal(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).length, companies, 'every buyer is still proven')
  } finally { globalThis.fetch = real }
})

// Review finding C1 on #2633: a company its fit answer keeps gives up the early question at once (the note fit_kept), not when its
// whole research ends. That release carries this change's speed gain.
test('#2607 a company its fit answer keeps frees the early question while its research goes on', async () => {
  const real = globalThis.fetch
  const companies = 3, parallel = 2
  // The first company asks early and its fit answer keeps it. Its research turn is then held until a company whose fit question goes
  // out after that answer has its own fit answer, so that company's fit question is asked while the first company's research runs.
  // A search that asks no such fit question would wait for ever: after twenty seconds the turn is let go and it fails below.
  const fitOrder: string[] = [], fitAnswered = new Set<string>(), early = new Set<string>(), duringResearch: string[] = []
  let letGo!: () => void, released = false, held = false, byTimer = false
  const researchHeld = new Promise<void>(resolve => { letGo = () => { released = true; resolve() } })
  const fallback = setTimeout(() => { byTimer = true; letGo() }, 20_000)
  const w = world({ companies, flatPlan: true })
  const answer = (value: unknown) => Response.json({ text: JSON.stringify(value), model: CODEX_MODEL, usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } })
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({ ...CONTRACT, codex_test: true, qualify: 'v1' })
    const b = u.hostname === 'hermes.fixture.test' ? JSON.parse(String(init?.body)) as { prompt: string; response_kind: string } : null
    const company = b?.prompt.includes('\nORGANISATION: ') ? JSON.parse(b.prompt.split('\nORGANISATION: ')[1].split('\n')[0]) as string : null
    if (company && b!.prompt.startsWith('Decide two things')) {
      fitOrder.push(company)
      if (fitAnswered.has(fitOrder[0])) duringResearch.push(company)
      await later(() => fitAnswered.add(company), 20)
      if (duringResearch[0] === company) letGo()
      return answer(fitRecord({ competitive_relation: 'end_buyer', area: 'not_stated' }))
    }
    if (company && b!.response_kind === 'buyer_qualify') {
      if (!fitAnswered.has(company)) early.add(company)
      return answer({ ...match, deciding_quote: `${company} operates an Oakville office for forty staff.` })
    }
    if (b?.response_kind === 'buyer_research_turn' && (JSON.parse(b.prompt.split('\nBUYER: ')[1].split('\n')[0]) as { company: string }).company === fitOrder[0]) {
      held ||= !released
      await researchHeld
    }
    return w.fetch(input as string, init)
  }) as typeof fetch
  try {
    const r = await withEnv({ DAZL_BUYER_FIT_CHECK: undefined, DAZL_CHATGPT_TEST_USERS: 'private', DAZL_SEARCH_RESEARCH_PARALLEL: String(parallel) }, () =>
      withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, { apiKey: 'fixture', maxUsd: 1, readPage: w.readPage }))))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(byTimer, false, 'a company asked its fit question while the first company\'s research was held')
    assert.ok(held, 'the first company\'s research turn was held')
    assert.ok(early.has(fitOrder[0]), 'the first company asked early')
    assert.ok(early.has(duringResearch[0]), `${duringResearch[0]} asked its qualify question early while the first company's research went on`)
    assert.equal(r.leads.filter(l => l.proof === 'confirmed' && isShown(l)).length, companies, 'every buyer is still proven')
  } finally { clearTimeout(fallback); globalThis.fetch = real }
})
