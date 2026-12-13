// The research stage as a whole (lib/search/company-agent/index.ts): many companies, each with its own agent, sharing the
// search and read tools, inside the time one search is given. The model is a script or a fake completion service; the
// pages are fixed; the checks are the product's real ones.
import test from 'node:test'
import assert from 'node:assert/strict'
import { isShown, type CheckedLead } from '../lib/discover/check.ts'
import { SpendRefused } from '../lib/llm/spend-guard.ts'
import { runWithoutAccountSpend } from '../lib/scan/spend-cap.ts'
import { companyAgentConfig, type CompanyAgentConfig } from '../lib/search/company-agent/config.ts'
import { createGovernor } from '../lib/search/company-agent/governor.ts'
import { startCompanyAgents, type CompanyAgentsSetup, type ResearchedLead } from '../lib/search/company-agent/index.ts'
import { gatewayModel } from '../lib/search/company-agent/model.ts'
import type { AgentPage, SearchHit } from '../lib/search/company-agent/tools.ts'
import { MemoryWorkList } from '../lib/search/company-agent/work-list.ts'
import { SELLER, VENUES, candidate, scripted, venue } from './helpers/company-agent-world.ts'

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const settings = (over: Partial<CompanyAgentConfig> = {}): CompanyAgentConfig => ({ ...companyAgentConfig({ DAZL_MODEL_START_GAP_MS: '0', DAZL_MODEL_BACKOFF_MS: '15', DAZL_MODEL_BACKOFF_MAX_MS: '60' }), lastTurnMs: 300, startMarginMs: 0, ...over })
const usage = () => ({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 0, requests: 0, usd: 0 })
// Which made-up venue a prompt is about, read from its COMPANY line.
const about = (prompt: string) => venue(JSON.parse(prompt.split('\nCOMPANY: ')[1].split('\n')[0]).company as string)
function stage(venues: ReturnType<typeof venue>[], over: Partial<CompanyAgentsSetup> & { results?: Record<string, SearchHit[]>; cfg?: CompanyAgentConfig } = {}) {
  const pages: AgentPage[] = venues.flatMap(v => v.pages), searched: string[][] = [], read: string[] = []
  const published: CheckedLead[] = [], done: Array<{ lead: ResearchedLead; researched: boolean; why: string | null; found: string }> = [], started: string[] = [], log: Record<string, unknown>[] = []
  const agents = startCompanyAgents({
    startedAt: Date.now(), search: SELLER, usage: usage(), maxUsd: Infinity, cfg: over.cfg ?? settings(),
    searchWeb: async queries => { searched.push([...queries]); await sleep(10); return Object.fromEntries(queries.map(q => [q, over.results?.[q] ?? []])) },
    readPage: async url => { read.push(url); await sleep(2); return pages.find(p => p.url === url) ?? null },
    mx: async () => true,
    publish: lead => { published.push(lead) },
    started: company => { started.push(company) },
    done: (lead, how) => { done.push({ lead, researched: how.researched, why: how.why, found: how.found }) },
    log: event => { log.push(event) },
    ...over,
  })
  return { agents, searched, read, published, done, started, log }
}
const careful = (prompt: string, turn: number) => { const v = about(prompt); return turn === 0 ? { action: 'read', urls: [`${v.base}/people`] } : { action: 'finish', record: v.record } }

test('each company handed over is researched by its own agent and comes back once, verified, through the same storage', async () => {
  const venues = VENUES.slice(0, 5).map(venue), turns = new Map<string, number>()
  const model = scripted(prompt => { const v = about(prompt), n = turns.get(v.name) ?? 0; turns.set(v.name, n + 1); return careful(prompt, n) })
  const s = stage(venues, { ask: model.ask })
  await s.agents.add(venues.slice(0, 3).map(v => v.lead), lead => ({ title: lead.company, snippet: 'A recital venue.' }))
  await s.agents.add(venues.slice(3).map(v => v.lead))
  const report = await s.agents.finish()
  assert.deepEqual(s.done.map(d => d.found).sort(), venues.map(v => v.name).sort(), 'every company came back, once')
  assert.ok(s.done.every(d => d.researched && d.why === null))
  for (const v of venues) {
    const lead = s.done.find(d => d.found === v.name)!.lead
    assert.deepEqual([lead.proof, isShown(lead), lead.domain, lead.person, lead.title, lead.email, lead.contact_research?.reason], ['confirmed', true, v.host, v.keeper, 'Keeper of Instruments', v.record.email, 'verified_work_email'], v.name)
  }
  assert.deepEqual(s.published.map(l => l.company).sort(), venues.map(v => v.name).sort(), 'each was stored')
  assert.deepEqual(s.started.sort(), venues.map(v => v.name).sort())
  assert.deepEqual({ candidates: report.candidates, researched: report.researched, not_researched: report.not_researched, shown: report.shown, person: report.with_person, title: report.with_title, email: report.with_email, route: report.with_route, turns: report.turns, stopped: report.stopped }, { candidates: 5, researched: 5, not_researched: 0, shown: 5, person: 5, title: 5, email: 5, route: 5, turns: 10, stopped: null })
  // one line a search, with the counts
  const [line] = s.log.filter(e => e.type === 'company_agents_complete')
  assert.deepEqual([line.candidates, line.researched, line.not_researched, line.turns, line.pages_read, line.queries, line.rate_limit_waits, line.model, line.effort], [5, 5, 0, 10, 10, 0, 0, 'claude-fable-5-2', 'high'])
  assert.ok(typeof line.seconds === 'number' && typeof line.usd === 'number' && typeof line.input_tokens === 'number' && typeof line.queries_shared === 'number')
  assert.equal(s.log.filter(e => e.type === 'company_agent_done').length, 5, 'and one line a company')
  assert.equal(JSON.stringify(s.log).includes('@'), false, 'no address is ever written to the log')
})

test('two agents that ask the same question cause one search, and a page two of them want is read once', async () => {
  const venues = VENUES.slice(0, 4).map(venue)
  const shared = 'recital venues Zennorvale directory', directory = 'https://directory.fixture.test/zennorvale-venues'
  const listing: AgentPage = { url: directory, title: 'Venues in Zennorvale', page_age: null, text: 'Venues in Zennorvale\n' + venues.map(v => v.name).join('\n') }
  const turns = new Map<string, number>()
  const model = scripted(prompt => {
    const v = about(prompt), n = turns.get(v.name) ?? 0
    turns.set(v.name, n + 1)
    // every agent asks the same question in its own spacing and case, plus one of its own; then they all open the same listing
    return n === 0 ? { action: 'search', queries: [n % 2 ? shared.toUpperCase() : `  ${shared} `, `"${v.name}" news`] } : n === 1 ? { action: 'read', urls: [directory, `${v.base}/people`] } : { action: 'finish', record: v.record }
  })
  const s = stage(venues, { ask: model.ask, results: { [shared]: [{ url: directory, title: 'Venues in Zennorvale', snippet: 'A list.' }] }, readPage: undefined })
  // (the stage above was built with this test's pages plus the listing)
  const pages = [...venues.flatMap(v => v.pages), listing], read: string[] = [], searched: string[][] = []
  const again = stage(venues, { ask: model.ask, results: { [shared]: [{ url: directory, title: 'Venues in Zennorvale', snippet: 'A list.' }] }, readPage: async url => { read.push(url); await sleep(15); return pages.find(p => p.url === url) ?? null }, searchWeb: async queries => { searched.push([...queries]); await sleep(25); return Object.fromEntries(queries.map(q => [q, q.trim().toLowerCase() === shared ? [{ url: directory, title: 'Venues in Zennorvale', snippet: 'A list.' }] : []])) } })
  void s
  await again.agents.add(venues.map(v => v.lead))
  const report = await again.agents.finish()
  const asked = searched.flat()
  assert.equal(asked.filter(q => q.trim().toLowerCase() === shared).length, 1, `the shared question reached the search service once: ${JSON.stringify(searched)}`)
  assert.equal(asked.length, 1 + venues.length, 'plus each agent\'s own question')
  assert.equal(new Set(asked.map(q => q.trim().toLowerCase())).size, asked.length, 'no question twice')
  assert.equal(read.filter(u => u === directory).length, 1, 'the listing was fetched once for all four')
  assert.equal(new Set(read).size, read.length, 'no page was fetched twice')
  assert.deepEqual([report.queries, report.queries_shared, report.pages_shared], [5, 3, 3])
  // every agent still got the answer and went on to open the listing it named
  assert.ok(model.prompts.filter(p => p.includes(`READ ${directory}`)).length >= venues.length)
  assert.equal(report.researched, 4)
})

test('a model that answers 429 is waited out and asked again: every company still finishes, later, and none is marked as failed', async () => {
  const venues = VENUES.slice(0, 3).map(venue), turns = new Map<string, number>()
  let calls = 0, refused = 0
  const contract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, subscription_auth: true, prompt_cache: true, models: ['claude-sonnet-4-6', 'claude-fable-5-2'], research: { model: 'claude-fable-5-2', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], max_tokens: 32000, prompt_max_bytes: 200000 } }
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input)).pathname === '/health') return Response.json(contract)
    // the provider refuses every third call, and the first two of all
    if (++calls <= 2 || calls % 3 === 0) { refused++; return Response.json({ error: 'completion_unavailable', provider_status: 429, retry_after_s: 0.02 }, { status: 429 }) }
    const prompt = (JSON.parse(String(init?.body)) as { prompt: string }).prompt, v = about(prompt), n = turns.get(v.name) ?? 0
    turns.set(v.name, n + 1)
    return Response.json({ response: JSON.stringify(careful(prompt, n)), model: 'claude-fable-5-2', usage: { input_tokens: 500, output_tokens: 80 } })
  }) as typeof fetch
  const cfg = settings(), governor = createGovernor(cfg.governor), u = usage()
  const s = stage(venues, { cfg, governor, usage: u, ask: gatewayModel(cfg, { url: 'http://completion.fixture.test:8900', token: 'fixture-token-only', governor, usage: u, maxUsd: Infinity, fetch: fake }) })
  const began = Date.now()
  await runWithoutAccountSpend('test', async () => { await s.agents.add(venues.map(v => v.lead)); return s.agents.finish() })
  const [line] = s.log.filter(e => e.type === 'company_agents_complete')
  assert.ok(refused >= 3, `the provider refused ${refused} calls`)
  assert.deepEqual([line.researched, line.not_researched, line.with_email], [3, 0, 3], 'a rate limit delayed them; it failed none')
  assert.ok(s.done.every(d => d.researched && d.lead.contact_research?.reason === 'verified_work_email'))
  assert.equal(line.rate_limited, refused)
  assert.ok((line.rate_limit_waits as number) >= 1 && (line.rate_limit_waited_ms as number) >= 15, 'it backed off')
  assert.ok(Date.now() - began >= 30)
  assert.equal(u.requests, 6, 'six answered turns; a refused call is not a request of the search')
})

test('when the search\'s time is up, finished companies are kept, running ones get one last turn, and the rest come back as found and not researched', async () => {
  const venues = VENUES.map(venue), turns = new Map<string, number>()
  const model = scripted(async prompt => {
    const v = about(prompt), n = turns.get(v.name) ?? 0
    turns.set(v.name, n + 1)
    if (prompt.includes('LAST TURN')) return { action: 'finish', record: { ...v.record, person: null, title: null, person_source_url: null, email: null, email_source_url: null } }
    await sleep(60)
    return careful(prompt, n)
  })
  const s = stage(venues, { ask: model.ask, cfg: settings({ searchMs: 330, parallel: 2, lastTurnMs: 200 }) })
  const began = Date.now()
  await s.agents.add(venues.map(v => v.lead))
  assert.equal(s.agents.timeUp(), false)
  const report = await s.agents.finish()
  const elapsed = Date.now() - began
  assert.ok(elapsed >= 320 && elapsed < 1200, `the stage ended with its time, not long after: ${elapsed} ms`)
  assert.equal(s.agents.timeUp(), true)
  assert.deepEqual(s.done.map(d => d.found).sort(), venues.map(v => v.name).sort(), 'every company handed over came back exactly once')
  const whole = s.done.filter(d => d.lead.contact_research?.reason === 'verified_work_email'), cut = s.done.filter(d => d.researched && d.lead.contact_research?.reason === 'no_verified_buying_role_person'), never = s.done.filter(d => !d.researched)
  assert.ok(whole.length >= 2, `some finished inside the time, with everything: ${whole.length}`)
  assert.ok(cut.length >= 1 && cut.length <= 2, `those running when the time was up said what they had in one last turn: ${cut.length}`)
  assert.ok(cut.every(d => isShown(d.lead) && d.lead.person === null))
  assert.ok(never.length >= 3, `the rest were never started: ${never.length}`)
  assert.equal(whole.length + cut.length + never.length, venues.length)
  for (const d of never) {
    assert.equal(d.why, 'search_time_ended')
    assert.deepEqual([d.lead.company, d.lead.proof, d.lead.person, d.lead.contact_research], [d.found, 'listed', null, { reason: 'research_budget_stopped', pages_read: 0, team_pages_read: 0, linkedin_match: false, turns: 0 }], 'as it was found, marked as not researched')
  }
  assert.deepEqual(s.published.map(l => l.company).sort(), [...whole, ...cut].map(d => d.found).sort(), 'what was researched is stored; a company never started has nothing to store yet')
  assert.deepEqual([report.candidates, report.researched, report.not_researched, report.not_researched_why], [9, whole.length + cut.length, never.length, { search_time_ended: never.length }])
  assert.equal(model.prompts.filter(p => p.includes('LAST TURN (the time for this company is up)')).length, cut.length)
  // a company found after the time was up is not lost either
  await s.agents.add([candidate('Jesterwick Rooms', 'https://jesterwickrooms.fixture.test/')])
  assert.deepEqual([s.done.at(-1)!.found, s.done.at(-1)!.researched, s.done.at(-1)!.why], ['Jesterwick Rooms', false, 'search_time_ended'])
  assert.equal(s.done.length, 10)
})

test('the likeliest buyers are researched first: found on what reads as their own website, named by the result, placed in the place searched', async () => {
  const venues = VENUES.slice(0, 4).map(venue)
  const listed = { ...candidate('Kestrelmoor Rooms', 'https://directory.fixture.test/kestrelmoor'), proof: 'unseen' as const }
  const model = scripted(prompt => ({ action: 'finish', record: about(prompt).record }))
  const s = stage(venues, { ask: model.ask, cfg: settings({ parallel: 1 }) })
  // handed over in the worst order: the one from a listing first
  await s.agents.add([listed, ...venues.map(v => v.lead)], lead => (lead.company === venues[2].name ? { title: lead.company, snippet: 'In Zennorvale.' } : null))
  await s.agents.finish()
  assert.equal(s.started[0], venues[2].name, 'its own website, the result names it, and places it in the place searched')
  assert.equal(s.started.at(-1), 'Kestrelmoor Rooms', 'the one only a listing mentions comes last')
  assert.deepEqual(s.started.slice(1, 4), [venues[0].name, venues[1].name, venues[3].name], 'among equals, the order found')
})

test('a search at its spending limit stops starting companies: what was researched stands, the rest come back as not researched and the stage says why', async () => {
  const venues = VENUES.slice(0, 6).map(venue), turns = new Map<string, number>()
  let calls = 0
  const model = scripted(prompt => { const v = about(prompt), n = turns.get(v.name) ?? 0; turns.set(v.name, n + 1); return careful(prompt, n) })
  const s = stage(venues, { cfg: settings({ parallel: 1 }), ask: async (prompt, opts) => { if (++calls > 5) throw new SpendRefused('scan_spend_cap'); return model.ask(prompt, opts) } })
  await s.agents.add(venues.map(v => v.lead))
  const report = await s.agents.finish()
  assert.equal(report.stopped, 'spend_limit')
  assert.deepEqual(s.done.filter(d => d.researched).map(d => d.found), [venues[0].name, venues[1].name], 'two were finished before the limit')
  assert.deepEqual(s.done.filter(d => !d.researched).map(d => [d.found, d.why]), venues.slice(2).map(v => [v.name, 'spend_limit']))
  assert.deepEqual([report.researched, report.not_researched, report.not_researched_why], [2, 4, { spend_limit: 4 }])
  assert.equal(calls, 6, 'nothing was asked of the model after the refusal')
})

test('a model that cannot be used at all fails no search silently: every company comes back as not researched, and the reason is logged as an error', async () => {
  const venues = VENUES.slice(0, 3).map(venue)
  const errors: string[] = [], real = console.error
  console.error = (line: unknown) => { errors.push(String(line)) }
  try {
    const s = stage(venues, { ask: async () => { throw Object.assign(new Error('research_model_not_offered'), { fatal: true }) } })
    await s.agents.add(venues.map(v => v.lead))
    const report = await s.agents.finish()
    assert.deepEqual([report.researched, report.not_researched, report.stopped], [0, 3, 'research_model_not_offered'])
    assert.ok(s.done.every(d => !d.researched && d.why === 'research_model_not_offered' && d.lead.contact_research?.reason === 'research_budget_stopped'))
    assert.ok(errors.some(e => e.includes('"type":"company_agents_unavailable"') && e.includes('research_model_not_offered')))
  } finally { console.error = real }
})

test('a search that is no longer this process\'s stops every agent at once and ends as that failure; two stages on one list never research a company twice', async () => {
  const venues = VENUES.slice(0, 4).map(venue)
  let beats = 0
  const model = scripted(async prompt => { await sleep(20); return careful(prompt, 0) })
  const s = stage(venues, { ask: model.ask, pulse: async () => { if (++beats > 2) throw new Error('scan_stopped: the job was taken away') } })
  await s.agents.add(venues.map(v => v.lead))
  await assert.rejects(s.agents.finish(), /the job was taken away/)

  const list = new MemoryWorkList<{ lead: CheckedLead; found: null }, ResearchedLead>()
  const all = VENUES.map(venue), turns = new Map<string, number>(), by = new Map<string, string[]>()
  const worker = (name: string) => {
    const m = scripted(async prompt => { const v = about(prompt), n = turns.get(v.name) ?? 0; turns.set(v.name, n + 1); by.set(v.name, [...(by.get(v.name) ?? []), name]); await sleep(3); return careful(prompt, n) })
    return stage(all, { ask: m.ask, list, worker: name, cfg: settings({ parallel: 2 }) })
  }
  const a = worker('first process'), b = worker('second process')
  await a.agents.add(all.map(v => v.lead))
  const [ra, rb] = await Promise.all([a.agents.finish(), b.agents.finish()])
  assert.equal(ra.researched + rb.researched, 9)
  for (const v of all) assert.equal(new Set(by.get(v.name)).size, 1, `${v.name} was researched by ${by.get(v.name)?.join(' and ')}`)
  assert.deepEqual([...a.done, ...b.done].map(d => d.found).sort(), all.map(v => v.name).sort(), 'each company came back once, from the stage that researched it')
})
