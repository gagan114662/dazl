// The research stage of a buyer search, done by one agent per company (DAZL_COMPANY_AGENT=2). The search hands over the
// companies it finds as it finds them; each is researched by its own agent (agent.ts) on the research model, with the search
// and read tools all agents of the search share (tools.ts), as many at once as the model governor allows (governor.ts,
// scheduler.ts), inside the time the search was given. Every company handed over comes back exactly once through `done`:
// researched, with whatever of its record passed the proof checks (record.ts), or marked as not researched with the reason.
// One line in the log at the end says what the whole stage did.
import type { DiscoverUsage, SeenPage } from '../../discover/agent.ts'
import type { CheckedLead } from '../../discover/check.ts'
import { fetchPageDetailed } from '../../scan/fetch-page.ts'
import { namesPlace, ownWebsiteAmong } from '../buyer-research-agent.ts'
import { readHardPage } from '../chrome-reader.ts'
import { researchCompany, type AgentOutcome, type AskModel } from './agent.ts'
import { companyAgentConfig, type CompanyAgentConfig } from './config.ts'
import { createGovernor, type Governor } from './governor.ts'
import { gatewayModel } from './model.ts'
import type { SearchBrief } from './prompt.ts'
import type { ResearchedLead } from './record.ts'
import { startScheduler, type Scheduler } from './scheduler.ts'
import { sharedTools, type AgentPage, type SearchHit, type SharedTools } from './tools.ts'
import { MemoryWorkList, type CompanyWorkList } from './work-list.ts'

export { companyAgentEnabled } from './config.ts'
export type { ResearchedLead } from './record.ts'

/** One company as the search handed it over: the lead as found, and the search result it was found in. */
export interface Candidate { lead: CheckedLead; found: { title?: string | null; snippet?: string | null } | null }
export type CompanyList = CompanyWorkList<Candidate, ResearchedLead>

export interface CompanyAgentsSetup {
  jobId?: string
  /** the search was stopped */
  signal?: AbortSignal
  /** when the search began: its time is counted from here */
  startedAt: number
  search: Omit<SearchBrief, 'today'>
  usage: DiscoverUsage
  maxUsd: number
  /** the free search service, as the search itself asks it */
  searchWeb: (queries: string[], maxAgeDays: number | undefined) => Promise<Record<string, SearchHit[]>>
  /** true when searchWeb really passes maxAgeDays on to a service that takes it; otherwise the agents are told results are from any time */
  searchTakesAge?: boolean
  /** the caller's own page reader, when it has one (tests); otherwise pages are read through every reader there is */
  readPage?: (url: string) => Promise<SeenPage | null>
  /** whether a domain has mail servers; throws when the lookup fails */
  mx: (domain: string) => Promise<boolean>
  /** stores a researched lead (the same storage the search's other research path feeds) */
  publish: (lead: CheckedLead) => void | Promise<void>
  /** a company's research began */
  started?: (company: string) => void
  /** every company handed over ends here once: with its record, or as found and not researched */
  done: (lead: ResearchedLead, how: { researched: boolean; why: string | null; turns: number; /** the name it was handed over under */ found: string }) => void | Promise<void>
  /** the search's own sign of life; when it throws, the search is no longer this process's and everything stops */
  pulse?: () => Promise<void>
  /** told about every model call, for the search's per-step record */
  meter?: (usd: number, inputTokens: number, outputTokens: number) => void
  // For tests and trials: the model, the settings, the list and this worker's name.
  ask?: AskModel
  cfg?: CompanyAgentConfig
  list?: CompanyList
  worker?: string
  governor?: Governor
  log?: (event: Record<string, unknown>) => void
}
export interface CompanyAgentsReport {
  candidates: number; researched: number; not_researched: number; not_researched_why: Record<string, number>
  shown: number; with_person: number; with_title: number; with_email: number; with_profile: number; with_route: number; with_dated_reason: number; ruled_out: number
  turns: number; queries: number; queries_shared: number; search_requests: number; pages_read: number; pages_shared: number
  rate_limit_waits: number; rate_limited: number; rate_limit_waited_ms: number
  input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; usd: number; seconds: number
  /** set when the stage could not go on (the spending limit, the model not usable) */
  stopped: string | null
}
export interface CompanyAgents {
  /** Hands over companies the search just found. */
  add(leads: CheckedLead[], found?: (lead: CheckedLead) => Candidate['found']): Promise<void>
  /** The search's time is up: nothing found from now on can still be researched. */
  timeUp(): boolean
  /** When the search's time ends (milliseconds since the epoch). */
  deadline: number
  /** No more companies will come. Resolves when every company has come back through `done`. */
  finish(): Promise<CompanyAgentsReport>
}

const sameHost = (a: URL, b: string) => { try { return a.hostname.replace(/^www\./, '') === new URL(b).hostname.replace(/^www\./, '') } catch { return false } }
/** One public page through every reader there is: the direct read (once more when it failed for no stated reason), then the
 *  keyless public reader, then the headless-browser reader when one is configured. Null when none could read it. */
export async function readEveryWay(url: string): Promise<AgentPage | null> {
  const direct = () => fetchPageDetailed(url, async () => null, AbortSignal.timeout(8000), { includeEmailLinks: true, includeNavigationLinks: true, allow: next => sameHost(next, url), blocked: () => {} })
  let page = await direct()
  if (!('text' in page) && page.fail === 'error') page = await direct()
  if ('text' in page) return { url, title: page.title, page_age: null, text: page.text, navigation_links: page.navigation_links, structured_contacts: page.structured_contacts, published: page.published ?? null, structured: page.structured ?? [] }
  // An address that answers "not found" is gone for every reader.
  return page.fail === 'not_found' ? null : readHardPage(url)
}

const unresearched = (lead: CheckedLead): ResearchedLead => ({ ...lead, contact_research: { reason: 'research_budget_stopped', pages_read: 0, team_pages_read: 0, linkedin_match: false, turns: 0 } })

export function startCompanyAgents(setup: CompanyAgentsSetup): CompanyAgents {
  const cfg = setup.cfg ?? companyAgentConfig(), log = setup.log ?? (event => console.info(JSON.stringify(event)))
  const began = Date.now(), deadline = setup.startedAt + cfg.searchMs
  const brief: SearchBrief = { ...setup.search, today: new Date(setup.startedAt).toISOString().slice(0, 10) }
  const governor = setup.governor ?? createGovernor(cfg.governor)
  const ask = setup.ask ?? gatewayModel(cfg, { url: process.env.HERMES_GATEWAY_URL || 'http://localhost:8900', token: process.env.DAZL_HERMES_GATEWAY_TOKEN ?? '', governor, usage: setup.usage, maxUsd: setup.maxUsd, meter: setup.meter, subscriptionOnly: process.env.DAZL_BUYER_RESEARCH_AGENT !== '0' })
  const tools: SharedTools = sharedTools({ ...cfg, searchTakesAge: cfg.searchTakesAge && setup.searchTakesAge === true }, {
    search: (queries, maxAgeDays) => setup.searchWeb(queries, maxAgeDays),
    read: setup.readPage ? async url => { const page = await setup.readPage!(url); return page?.text ? page : null } : readEveryWay,
  })
  // Whether a domain takes mail, asked once a search. A lookup that fails is "not known", never "no".
  const mail = new Map<string, Promise<boolean | null>>()
  const mx = (domain: string) => { const key = domain.toLowerCase(); if (!mail.has(key)) mail.set(key, setup.mx(key).catch(error => (['ENODATA', 'ENOTFOUND'].includes((error as { code?: string })?.code ?? '') ? false : null))); return mail.get(key)! }
  // The search's own sign of life failing means the search is no longer ours: every agent stops at once.
  const ours = new AbortController()
  const signal = setup.signal ? AbortSignal.any([setup.signal, ours.signal]) : ours.signal
  const pulse = async () => { try { await setup.pulse?.() } catch (error) { ours.abort(error); throw error } }

  const list: CompanyList = setup.list ?? new MemoryWorkList<Candidate, ResearchedLead>()
  const total = { turns: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, usd: 0 }
  const tally = { candidates: 0, researched: 0, not_researched: 0, why: {} as Record<string, number>, shown: 0, person: 0, title: 0, email: 0, profile: 0, route: 0, dated: 0, ruled_out: 0 }
  const outcomes = new Map<string, AgentOutcome>()
  const town = setup.search.place.split(',')[0].trim()
  // The likeliest buyers first, by what the search already holds: found on what reads as its own website, named by the result's
  // own title, placed by the result in the place searched. Among equals, the order found.
  const priority = (c: Candidate) => (ownWebsiteAmong(c.lead.company, town, [c.lead.evidence_url]) ? 3 : 0) + (c.lead.proof === 'listed' ? 2 : 0) + (namesPlace(`${c.found?.title ?? ''} ${c.found?.snippet ?? ''}`, setup.search.place) ? 1 : 0)

  const settle = async (found: string, lead: ResearchedLead, researched: boolean, why: string | null, outcome: AgentOutcome | null) => {
    if (researched) tally.researched++
    else { tally.not_researched++; tally.why[why ?? 'not_finished'] = (tally.why[why ?? 'not_finished'] ?? 0) + 1 }
    const parts = outcome?.parts
    if (outcome?.ruled_out) tally.ruled_out++
    if (parts?.proof) tally.shown++
    if (parts?.person) tally.person++
    if (parts?.title) tally.title++
    if (parts?.email) tally.email++
    if (parts?.linkedin) tally.profile++
    if (parts?.email || parts?.linkedin) tally.route++
    if (parts?.reason === 'dated') tally.dated++
    log({ type: 'company_agent_done', job_id: setup.jobId, company: lead.company, researched, why, reason: lead.contact_research?.reason ?? null, ...(outcome ? { end: outcome.end, ruled_out: outcome.ruled_out, turns: outcome.stats.turns, queries: outcome.stats.queries, reads: outcome.stats.reads, seconds: outcome.stats.seconds, input_tokens: outcome.stats.input_tokens, cache_read_tokens: outcome.stats.cache_read_tokens, cache_write_tokens: outcome.stats.cache_write_tokens, output_tokens: outcome.stats.output_tokens, usd: Math.round(outcome.stats.usd * 1e4) / 1e4, proof: !!parts?.proof, website: !!parts?.website, person: !!parts?.person, titled: !!parts?.title, email: !!parts?.email, profile: !!parts?.linkedin, dated_reason: parts?.reason ?? 'none' } : {}) })
    // A company whose research produced a record is stored like any researched lead; one never started has nothing to store yet.
    if (outcome) { await pulse(); await setup.publish(lead) }
    await setup.done(lead, { researched, why, turns: outcome?.stats.turns ?? 0, found })
  }

  const scheduler: Scheduler = startScheduler<Candidate, ResearchedLead>({
    list, worker: setup.worker ?? `search-${setup.jobId ?? 'local'}-${process.pid}`, parallel: cfg.parallel, deadline, startMarginMs: cfg.startMarginMs, leaseMs: cfg.leaseMs, signal,
    research: async (item, hold) => {
      setup.started?.(item.candidate.lead.company)
      // The hold on the company is renewed while its research runs, whether or not a turn ends in that time.
      const beating = setInterval(() => { void hold.renew().catch(() => false) }, Math.max(1000, Math.floor(cfg.leaseMs / 3)))
      try {
        const outcome = await researchCompany(item.candidate.lead, item.candidate.found, brief, {
          ask, tools, mx, cfg, signal: hold.signal,
          beat: async () => { await pulse(); return hold.renew() },
          ...(process.env.DAZL_COMPANY_AGENT_TRACE === '1' ? { note: (event: Record<string, unknown>) => log({ type: 'company_agent_turn', job_id: setup.jobId, company: item.candidate.lead.company, ...event }) } : {}),
        }, deadline)
        outcomes.set(item.id, outcome)
        total.turns += outcome.stats.turns
        for (const k of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'usd'] as const) total[k] += outcome.stats[k]
        return { result: outcome.lead, complete: outcome.complete, why: outcome.end, lost: outcome.end === 'lost', ...(outcome.end === 'spend_limit' ? { stop: 'spend_limit' } : {}) }
      } catch (error) {
        // The model cannot be used at all: this company and every one after it comes back as not researched, and the log says why.
        if (!(error as { fatal?: boolean } | null)?.fatal || signal.aborted) throw error
        const why = error instanceof Error ? error.message.slice(0, 60) : 'research_model_unavailable'
        console.error(JSON.stringify({ type: 'company_agents_unavailable', job_id: setup.jobId, why }))
        return { result: unresearched(item.candidate.lead), complete: false, why, stop: why }
      } finally { clearInterval(beating) }
    },
    settled: async (item, out) => { const outcome = outcomes.get(item.id) ?? null; outcomes.delete(item.id); await settle(item.candidate.lead.company, out.result ?? unresearched(item.candidate.lead), out.complete, out.why, outcome) },
  })

  let ended = false
  return {
    async add(leads, found) {
      const fresh = leads.map(lead => ({ lead, found: found?.(lead) ?? null })).map(c => ({ id: c.lead.company.trim().toLowerCase(), candidate: c, priority: priority(c) }))
      tally.candidates += await list.add(fresh)
      // Handed over after the stage ended (the search's time was up): found, and said to be not researched.
      if (ended) { for (const f of fresh) if (await list.markUnfinished(f.id, null, 'search_time_ended')) await settle(f.candidate.lead.company, unresearched(f.candidate.lead), false, 'search_time_ended', null) } else scheduler.wake()
    },
    timeUp: () => scheduler.timeUp(),
    deadline,
    async finish() {
      scheduler.close()
      let summary
      try { summary = await scheduler.done } finally { ended = true }
      const t = tools.stats(), g = governor.stats()
      const report: CompanyAgentsReport = {
        candidates: tally.candidates, researched: tally.researched, not_researched: tally.not_researched, not_researched_why: tally.why,
        shown: tally.shown, with_person: tally.person, with_title: tally.title, with_email: tally.email, with_profile: tally.profile, with_route: tally.route, with_dated_reason: tally.dated, ruled_out: tally.ruled_out,
        turns: total.turns, queries: t.queries_asked - t.queries_shared, queries_shared: t.queries_shared, search_requests: t.search_requests, pages_read: t.pages_read, pages_shared: t.pages_shared,
        rate_limit_waits: g.rate_limit_waits, rate_limited: g.rate_limited, rate_limit_waited_ms: g.waited_ms,
        input_tokens: total.input_tokens, output_tokens: total.output_tokens, cache_read_tokens: total.cache_read_tokens, cache_write_tokens: total.cache_write_tokens, usd: Math.round(total.usd * 1e4) / 1e4,
        seconds: Math.round((Date.now() - began) / 100) / 10, stopped: summary.stopped,
      }
      log({ type: 'company_agents_complete', job_id: setup.jobId, model: cfg.model, effort: cfg.effort, ...report })
      return report
    },
  }
}
