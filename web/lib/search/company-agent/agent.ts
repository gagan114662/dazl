// One company's research agent. The model decides what to look for and when it is done; this code only
//   (a) runs the two tools it may ask for (search, read), through the answers every agent of the search shares,
//   (b) keeps its allowances: turns, search queries, pages, and the time this company and this search were given,
//   (c) checks the record it ends with, part by part, against the pages that were fetched (record.ts), tells it once what
//       was dropped, and keeps the best record the checks accepted.
// When the turns or the time run out the agent is given one last turn to finish with what it has. A rate limit never ends a
// company: the model caller waits it out (governor.ts) until this company's time is up.
import type { CheckedLead } from '../../discover/check.ts'
import { SpendRefused } from '../../llm/spend-guard.ts'
import { TIME_RANGES, type CompanyAgentConfig, type TimeRange } from './config.ts'
import { ASK, QUERIES_PER_TURN, READS_PER_TURN, companyBlock, lastAsk, leftLine, pageResult, renderPrompt, searchBlock, searchResult, standingInstructions, unreadResult, type PromptState, type SearchBrief } from './prompt.ts'
import { checkRecord, cleanRecord, mergeChecks, type RecordCheck, type ResearchedLead } from './record.ts'
import { webAddress, type AgentPage, type SharedTools } from './tools.ts'

export interface TurnUsage { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; usd: number }
export interface ModelAnswer { value: unknown; usage: TurnUsage | null }
/** Asks the model one turn. prefixChars and breakpoints say where the prompt repeats what was sent before (prompt.ts). */
export type AskModel = (prompt: string, opts: { prefixChars: number; breakpoints: number[]; signal: AbortSignal }) => Promise<ModelAnswer>
/** The model answered, but not with something a turn can be read from. */
export class ModelReplyInvalid extends Error { constructor() { super('model_response_invalid'); this.name = 'ModelReplyInvalid' } }

export interface AgentDeps {
  ask: AskModel
  tools: SharedTools
  /** true: the domain takes mail; false: it has no mail servers; null: could not be found out */
  mx: (domain: string) => Promise<boolean | null>
  cfg: CompanyAgentConfig
  /** the whole search was stopped: everything ends at once, as an error */
  signal?: AbortSignal
  /** called after every turn; false means the company is no longer this worker's to research */
  beat?: () => Promise<boolean>
  /** one event a turn, for a trace */
  note?: (event: Record<string, unknown>) => void
}
export interface AgentStats { turns: number; queries: number; reads: number; finishes: number; seconds: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; usd: number }
/** How the research ended: by itself (finished, last_turn, ruled_out), or cut short (the rest). */
export type AgentEnd = 'finished' | 'last_turn' | 'ruled_out' | 'time_ended' | 'spend_limit' | 'model_unavailable' | 'lost'
export interface AgentOutcome { lead: ResearchedLead; end: AgentEnd; complete: boolean; stats: AgentStats; parts: RecordCheck['parts'] | null; ruled_out: RecordCheck['ruled_out'] }

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && !!s.trim()).map(s => s.trim()) : [])
// A person's own profile on the one network whose pages no reader can open: cited from the search result, never read.
const isProfile = (url: string) => /^https?:\/\/(?:[a-z0-9-]+\.)?linkedin\.com\/in\//i.test(url)
export async function researchCompany(candidate: CheckedLead, found: { title?: string | null; snippet?: string | null } | null, brief: SearchBrief, deps: AgentDeps, deadline: number): Promise<AgentOutcome> {
  const cfg = deps.cfg, started = Date.now(), stop = Math.min(deadline, started + cfg.companyMs)
  const stats: AgentStats = { turns: 0, queries: 0, reads: 0, finishes: 0, seconds: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, usd: 0 }
  const pages = new Map<string, AgentPage>()
  let queriesLeft = cfg.queries, readsLeft = cfg.reads, best: RecordCheck | null = null, lastRecord: string | null = null, invalid = 0
  // This company's own time: when it is up, whatever is in flight is let go and the last turn is given.
  const time = new AbortController()
  const timer = setTimeout(() => time.abort(new Error('company_time_ended')), Math.max(0, stop - Date.now()))
  const working = deps.signal ? AbortSignal.any([deps.signal, time.signal]) : time.signal
  const left = () => leftLine({ turns: cfg.turns - stats.turns, queries: queriesLeft, reads: readsLeft, minutes: (stop - Date.now()) / 60_000 })

  const end = (how: AgentEnd): AgentOutcome => {
    clearTimeout(timer)
    stats.seconds = Math.round((Date.now() - started) / 100) / 10
    const read = [...pages.values()].filter(p => p.text).length
    // Cut short before any record passed a check: the company stands as it was found, marked as not finished.
    const lead: ResearchedLead = best?.lead ?? { ...candidate, contact_research: { reason: 'research_budget_stopped', pages_read: read, team_pages_read: 0, linkedin_match: false, turns: stats.turns } }
    return { lead, end: how, complete: how === 'finished' || how === 'last_turn' || how === 'ruled_out', stats, parts: best?.parts ?? null, ruled_out: best?.ruled_out ?? null }
  }
  const keep = (page: AgentPage) => {
    const old = pages.get(page.url)
    pages.set(page.url, { ...page, search_title: old?.search_title ?? old?.title ?? undefined, search_snippet: old?.search_snippet })
  }
  const open = async (url: string, part: number): Promise<{ full: string; brief: string }> => {
    const same = (text: string) => ({ full: text, brief: text })
    if (!webAddress(url)) return same(unreadResult(url, 'not a public web address'))
    if (isProfile(url)) return same(unreadResult(url, 'a personal profile page cannot be opened; give the address of the search result that returned it instead'))
    const have = pages.get(url)
    if (have?.text) return pageResult(have, part, cfg.pageChars)
    if (readsLeft <= 0) return same(unreadResult(url, 'no pages are left for this company'))
    readsLeft--
    stats.reads++
    const answer = await deps.tools.read(url, working)
    if (!answer.page?.text) return same(unreadResult(url, answer.waited_out ? 'it did not answer in time' : 'it could not be read (refused, missing or empty)'))
    keep({ ...answer.page, url })
    return pageResult(pages.get(url)!, part, cfg.pageChars)
  }

  try {
    // What the search already holds about the company: the result it was found in, and the page itself when it can be read.
    if (found && webAddress(candidate.evidence_url)) pages.set(candidate.evidence_url, { url: candidate.evidence_url, title: found.title ?? null, search_title: found.title ?? undefined, search_snippet: found.snippet ?? undefined, text: null, page_age: null })
    let foundOn = ''
    try { foundOn = (await open(candidate.evidence_url, 1)).full } catch (error) { if (deps.signal?.aborted) throw error }
    const state: PromptState = {
      standing: standingInstructions(cfg), search: searchBlock(brief),
      company: companyBlock({ company: candidate.company, foundOn: candidate.evidence_url, why: candidate.why, resultTitle: found?.title, resultSnippet: found?.snippet }) + (foundOn ? `THE PAGE IT WAS FOUND ON, ALREADY OPENED:\n${foundOn}\n` : '') + left(),
      turns: [], shortened: 0,
    }
    let lastWhy: string | null = null
    for (;;) {
      deps.signal?.throwIfAborted()
      if (lastWhy === null && Date.now() >= stop) lastWhy = 'the time for this company is up'
      if (lastWhy === null && stats.turns >= cfg.turns - 1) lastWhy = 'this is the last of your turns'
      const last = lastWhy !== null
      // The last turn has its own short time, so that a company whose time is already up can still say what it found.
      const closing = last ? new AbortController() : null
      const closingTimer = closing ? setTimeout(() => closing.abort(new Error('last_turn_time_ended')), Math.max(cfg.lastTurnMs, stop - Date.now())) : null
      const signal = closing ? AbortSignal.any([...(deps.signal ? [deps.signal] : []), closing.signal]) : working
      const rendered = renderPrompt(state, last ? lastAsk(lastWhy!) : ASK, cfg.promptBytes)
      let answer: ModelAnswer
      const asked = Date.now()
      try { answer = await deps.ask(rendered.prompt, { prefixChars: rendered.prefixChars, breakpoints: rendered.breakpoints, signal }).finally(() => { if (closingTimer) clearTimeout(closingTimer) }) } catch (error) {
        if (deps.signal?.aborted) throw error
        if (error instanceof SpendRefused) return end('spend_limit')
        // Not this company's failure (the model cannot be used at all): the caller decides what becomes of the search.
        if ((error as { fatal?: boolean } | null)?.fatal) throw error
        if (signal.aborted) { if (last) return end('time_ended'); lastWhy = 'the time for this company is up'; continue }
        if (error instanceof ModelReplyInvalid && ++invalid < 2 && !last) continue
        deps.note?.({ model_failed: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 160) : 'unknown' })
        return end('model_unavailable')
      }
      stats.turns++
      if (answer.usage) { stats.input_tokens += answer.usage.input_tokens; stats.output_tokens += answer.usage.output_tokens; stats.cache_read_tokens += answer.usage.cache_read_tokens; stats.cache_write_tokens += answer.usage.cache_write_tokens; stats.usd += answer.usage.usd }
      const step = (answer.value && typeof answer.value === 'object' && !Array.isArray(answer.value) ? answer.value : {}) as Record<string, unknown>
      const action = typeof step.action === 'string' ? step.action : ''
      const note = typeof step.note === 'string' ? step.note.slice(0, 300) : null
      deps.note?.({ turn: stats.turns, action: action || 'none', ms: Date.now() - asked, ...(answer.usage ? { input_tokens: answer.usage.input_tokens, cache_read_tokens: answer.usage.cache_read_tokens, cache_write_tokens: answer.usage.cache_write_tokens, output_tokens: answer.usage.output_tokens } : {}) })
      let said: string, result: { full: string; brief: string }
      if (action === 'finish' || last) {
        const record = cleanRecord(step.record)
        stats.finishes++
        const check = await checkRecord(candidate, record, [...pages.values()], { place: brief.place, now: new Date(), reasonDays: cfg.reasonDays, mx: deps.mx }, { turns: stats.turns })
        // A record that rules the organisation out stands whatever came before; otherwise what either record proved is kept.
        best = best ? mergeChecks(best, check) : check
        if (check.ruled_out) return end('ruled_out')
        const same = JSON.stringify(record) === lastRecord
        lastRecord = JSON.stringify(record)
        if (last) return end('last_turn')
        if (!check.dropped.length || same) return end('finished')
        const stands = `proof of the organisation: ${check.parts.proof ? 'stands' : 'does not stand'}; own website: ${check.parts.website ? 'established' : 'not established'}; person: ${check.parts.person ? (check.parts.title ? 'stands with the role' : 'stands without a role') : 'none'}; email: ${check.parts.email ? 'stands' : 'none'}; profile: ${check.parts.linkedin ? 'stands' : 'none'}; reason: ${check.parts.reason === 'dated' ? `dated ${check.lead.dated_reason?.date}` : check.parts.reason === 'undated' ? 'kept without a date' : 'none'}`
        const text = `CHECKED BY CODE. ${stands}.\nNot accepted:\n${check.dropped.map(d => `- ${d}`).join('\n')}\nRepair what a page can prove (read or search first if needed), then finish again. To end with what stands, finish again with the same record.`
        said = JSON.stringify({ note, action: 'finish', record })
        result = { full: text, brief: text }
      } else if (action === 'search') {
        const queries = strings(step.queries).slice(0, QUERIES_PER_TURN).map(q => q.slice(0, 300)), range = TIME_RANGES.includes(step.time_range as TimeRange) ? step.time_range as TimeRange : null
        said = JSON.stringify({ note, action, queries, time_range: range })
        if (!queries.length) result = { full: 'A search needs queries.', brief: 'A search needs queries.' }
        else if (queriesLeft <= 0) result = { full: 'No search queries are left for this company: read pages, or finish.', brief: 'No search queries were left.' }
        else {
          try {
            const answers = await deps.tools.search(queries.slice(0, queriesLeft), range, working)
            // An answer another agent already had cost the search service nothing, and costs this company nothing.
            const fresh = answers.filter(a => !a.shared).length
            queriesLeft -= fresh
            stats.queries += fresh
            for (const a of answers) for (const hit of a.hits) if (!pages.get(hit.url)?.text && webAddress(hit.url)) pages.set(hit.url, { url: hit.url, title: hit.title, search_title: hit.title, search_snippet: hit.snippet, text: null, page_age: null })
            result = searchResult(answers, range)
          } catch (error) {
            if (deps.signal?.aborted) throw error
            result = { full: 'The search did not answer before this company\'s time was up.', brief: 'The search did not answer in time.' }
          }
        }
      } else if (action === 'read') {
        const urls = [...new Set(strings(step.urls))].slice(0, READS_PER_TURN), part = Number.isInteger(step.part) && (step.part as number) >= 1 ? step.part as number : 1
        said = JSON.stringify({ note, action, urls, ...(part > 1 ? { part } : {}) })
        if (!urls.length) result = { full: 'A read needs urls.', brief: 'A read needs urls.' }
        else {
          try {
            const opened = await Promise.all(urls.map(url => open(url, urls.length === 1 ? part : 1)))
            result = { full: opened.map(o => o.full).join('\n\n'), brief: opened.map(o => o.brief).join('\n\n') }
          } catch (error) {
            if (deps.signal?.aborted) throw error
            result = { full: 'The pages did not answer before this company\'s time was up.', brief: 'The pages did not answer in time.' }
          }
        }
      } else {
        said = JSON.stringify({ note, action: action.slice(0, 40) || null })
        result = { full: 'Choose one action: "search", "read" or "finish". There are no other tools.', brief: 'Not an action.' }
      }
      state.turns.push({ said, result: result.full, brief: result.brief, left: left() })
      if (deps.beat && !(await deps.beat())) return end('lost')
    }
  } finally { clearTimeout(timer) }
}

