// The whole discovery run, used by the scan lane (lib/scan/runner.ts) and by the benchmark (scripts/discover-bench.mts), so both
// measure and ship the same thing:
//   1. one Claude loop finds leads; dazl checks each proof page;
//   2. if fewer than `wantShown` leads are shown and the budget has room, a second loop looks for different companies;
//   3. a small-model pass fills the person, website and published email that shown leads still lack.
// What a run may spend is stated by the caller.
import { combineParseDropCounts, type ParseDropCounts } from './parse-drop-counts.ts'
import { discoveryContactRank, discoverLeads, sameDiscoveryAccount, sameDiscoveryProof, type DiscoverInput, type DiscoverUsage, type DiscoveredLead, type SeenPage } from './agent.ts'
import { accountSite } from '../scan/company-identity.ts'
import { atsPostingRef } from '../sources/ats-posting.ts'
import { companyKey } from '../scan/evidence.ts'
import { configuredSearchAllowance, createSearchBudget, searchAllowance } from './search-budget.ts'
import { meterSignalJudge, signalJudge, type SignalJudge } from './entail.ts'
import { requestConditions } from './conditions.ts'
import { checkEmailSource, checkLeads, isShown, postingRecord, type CheckedLead } from './check.ts'
import { dropUnseenProfile, enrichLeads, mergeEnriched, needsEnrichment } from './enrich.ts'
import { requestAsksForNewLeader } from './new-leader-plan.ts'
import { SpendRefused } from '../llm/spend-guard.ts'
import { requestAsksForHiring } from './hiring-role-plan.ts'
import { classifyProviderFailure } from '../llm/provider-refusal.ts'
import { PROVIDER_RETRY_TOTAL_WAIT_MS } from '../llm/provider-retry.ts'

export interface DiscoveryBudget { maxUsd: number; maxSearches?: number; maxFetches?: number; enrichLeads?: number; wantShown?: number }
// docs/SPEC.md rule 3: a run's own counts scale with the companies it found, or are settings. The people pass takes every lead that
// lacks a person or contact, bounded by the money left; an operator may set a ceiling (DAZL_DISCOVER_ENRICH_LEADS). The second search
// runs while fewer than DAZL_DISCOVER_WANT_SHOWN leads are shown (default 5). A setting that is not a whole number is ignored.
export const DEFAULT_WANT_SHOWN = 5
const setting = (raw: string | undefined): number | null => raw !== undefined && /^\d{1,6}$/.test(raw.trim()) ? Number(raw.trim()) : null
export const configuredEnrichLeads = (env: Record<string, string | undefined> = process.env): number | null => setting(env.DAZL_DISCOVER_ENRICH_LEADS)
export const configuredWantShown = (env: Record<string, string | undefined> = process.env): number => setting(env.DAZL_DISCOVER_WANT_SHOWN) ?? DEFAULT_WANT_SHOWN
// pages: every URL the run's searches and page reads returned (the scan lane looks for LinkedIn posts among them).
export interface DiscoveryRun { pages: string[]; leads: CheckedLead[]; usd: number; searches: number; requests: number; passes: number; enriched: number; emailDropped: number; stop: string; model: string; note: string | null; accountingUncertain?: boolean; discoveryUncertain?: boolean; providerRefused?: boolean; parse_counts?: ParseDropCounts; cut_short?: CutShort[]; conditions?: string[]
  // The search ended at its own spending limit (lib/search/hermes-search.ts): the refusal that ended it ('scan_spend_cap', its budget;
  // 'over_cap', its cap in the ledger), how many companies it had checked by then and how many it had found and did not reach.
  budget_stop?: { reason: string; checked: number; unchecked: number }
  // A request naming several countries (lib/search/market-sources.ts): each market's original request beside its translation, and
  // what its share of the first round was and got.
  markets?: import('../search/market-sources.ts').MarketSearch[]
  // Which kinds of buying signal the search planner read the request as asking for, in any language (request-reading.ts), when its
  // plan gave them. The lead card's notes read it from the run report.
  reading?: import('./request-reading.ts').RequestReading
  // Leads that still lack a person or contact because the people pass did not reach them (its setting or the money left); said
  // beside the cut_short cause, never dropped silently.
  people_not_looked_up?: number
  // Whether the qualify question was asked (lib/search/hermes-search.ts QualifyState): 'on', or 'off:<why>'. Without it no lead
  // gets a profile-fit grade, so none can be Ready on profile fit alone.
  qualify?: string
  // The company-picking step (lib/search/hermes-search.ts SortingCounts): how many companies the model proposed and why each
  // was cut, so a search that ends with none says where they went.
  recovery?: import('../search/recovery.ts').RecoveryReport
  sorting?: { batches: number; unreadable: number; proposed: number; off_list: number; accepted: number; cut: Record<string, number> } }
// Each way a run ended before it had done what it set out to do, so a finished scan can say its result is partial and why
// (lib/scan/progress.ts puts the words to these). A run that found what was asked for and ended on its own records none.
//   second_pass_no_room / second_pass_refused: fewer leads shown than asked for, and the money left did not allow another search.
//   search_cap_short: the search limit was reached with fewer leads shown than asked for.
//   second_pass_<end>: the second search itself did not finish its answer (cut off, paused, declined, or ended without saying why).
//     The first search's own end is the run's `stop`; a later ordinary end never replaces an earlier interruption.
//   people_pass_no_room / people_pass_refused: leads lack a person or contact, and the money left did not allow looking them up.
//   people_pass_partial_room: the money left paid for looking up only some of the leads the pass was going to take.
//   people_pass_capped: the run's own setting (a profile's lookup limit, DAZL_DISCOVER_ENRICH_LEADS) left some leads not looked up yet.
//   companies_unchecked: some companies' research broke and they were skipped (lib/search/hermes-search.ts).
//   spend_limit: the search reached its own spending limit and ended with the companies it had checked by then (same file).
//   account_spend_limit: the same end, reached at the account's day or month spending limit instead of the search's own.
//   markets_unsearched: the request named several countries and at least one got no answered search of its own (#2257).
export const CUT_SHORT = ['second_pass_no_room', 'second_pass_refused', 'second_pass_max_tokens', 'second_pass_pause_turn', 'second_pass_refusal', 'second_pass_unknown', 'search_cap_short', 'people_pass_no_room', 'people_pass_partial_room', 'people_pass_capped', 'people_pass_refused', 'engine_incomplete', 'engine_stopped', 'engine_deadline', 'engine_spend_limit', 'companies_unchecked', 'spend_limit', 'account_spend_limit', 'markets_unsearched'] as const
export type CutShort = typeof CUT_SHORT[number]
export interface DiscoveryDeps {
  apiKey: string
  fetch?: typeof fetch
  /** Provider transport only; public proof reads still use fetch. */
  providerFetch?: typeof fetch
  signal?: AbortSignal
  discover?: typeof discoverLeads
  enrich?: typeof enrichLeads | null
  judge?: SignalJudge | null
  now?: Date
}

const r4 = (n: number) => Math.round(n * 10000) / 10000
// The ends of a search that mean it did not finish its answer (lib/discover/agent.ts); anything else that is not an ordinary end counts as unknown.
const INTERRUPTED = new Set(['max_tokens', 'pause_turn', 'refusal', 'unknown'])
// What the people pass has cost at most on the benchmark; a second search pass must leave room for it under the run's ceiling.
const PEOPLE_PASS_USD = 0.15
// What one lead costs in the people pass at most in the ordinary case (lib/discover/enrich.ts): 4 web searches at US$0.01 each, plus the
// small model's tokens. Not a strict ceiling: a call the server pauses and resumes can search again (up to 12 searches, US$0.12).
// That rare case is covered by the gap between what a run may spend (80% of its reservation) and the reservation itself.
const PEOPLE_LEAD_USD = 0.045

function employerPostingUrl(raw: string, lead: DiscoveredLead, aggregator: URL): string | null {
  const url = URL.parse(raw)
  if (url?.protocol !== 'https:' || url.username || url.password || url.port) return null
  const host = url.hostname.replace(/^www\./, '')
  if (host === aggregator.hostname.replace(/^www\./, '')) return null
  const ats = atsPostingRef(raw)
  if (host === 'jobs.ashbyhq.com' && !ats) return null
  const employer = companyKey(lead.company).replace(/[^a-z0-9]/g, '')
  const owned = ats
    ? employer.length >= 4 && ats.org.toLowerCase().replace(/[^a-z0-9]/g, '') === employer
    : host === lead.domain && /(?:^|\/)(?:careers|jobs|vacancies)(?:\/|$)/i.test(url.pathname)
  return owned ? url.href : null
}

function employerAlternate(lead: DiscoveredLead, seen: SeenPage[]): DiscoveredLead | null {
  const aggregator = URL.parse(lead.evidence_url)
  if (!aggregator || !/(^|\.)(?:indeed\.[a-z.]+|ziprecruiter\.com|talent\.com)$/i.test(aggregator.hostname)) return null
  const alternative = lead.alternate_evidence
  const urls = new Set(seen.map(page => employerPostingUrl(page.url, lead, aggregator)).filter(url => url !== null))
  const preferred = alternative && employerPostingUrl(alternative.url, lead, aggregator)
  const explicit = preferred && urls.has(preferred)
  const evidence_quote = explicit ? alternative?.quote : lead.evidence_quote
  if (!evidence_quote?.trim()) return null
  let evidence_url = explicit ? preferred : urls.size === 1 ? [...urls][0] : null
  if (!evidence_url && urls.size > 1) {
    // Only disambiguate with the cited opening in text already read during this run.
    const quote = evidence_quote.trim().toLowerCase()
    const matching = new Set<string>()
    for (const page of seen) {
      if (!page.text?.toLowerCase().includes(quote)) continue
      const url = employerPostingUrl(page.url, lead, aggregator)
      if (url) matching.add(url)
    }
    if (matching.size === 1) evidence_url = [...matching][0]
  }
  if (!evidence_url) return null
  return { ...lead, evidence_url, evidence_quote, signal_date: null, alternate_evidence: undefined }
}

async function checkRunLeads(result: { leads: DiscoveredLead[]; seen: SeenPage[] }, deps: DiscoveryDeps, judge: SignalJudge | null): Promise<CheckedLead[]> {
  const inputs = result.leads.map(lead => dropUnseenProfile(lead, result.seen))
  const checked = await checkLeads(inputs, result.seen, deps.fetch, 4, judge?.ask)
  const alternates = checked.flatMap((lead, index) => {
    if (lead.proof === 'gone' || lead.contradicted_conditions?.length || (isShown(lead) && lead.proof_read_by && lead.evidence_url === inputs[index].evidence_url)) return []
    if (isShown(lead) && lead.date_source === 'page' && lead.date_on_page) return []
    const candidate = employerAlternate(inputs[index], result.seen)
    return candidate ? [{ index, candidate }] : []
  })
  if (!alternates.length || deps.signal?.aborted) return checked
  const records = alternates.map(({ candidate }) => postingRecord(candidate.evidence_url))
  const recordUrls = new Set(records.flatMap(record => record ? [record.url] : []))
  const bodies = new Map<string, Promise<unknown>>()
  // A redirect cannot establish the date of the employer posting we intend to cite.
  const read: typeof fetch = async (url, init) => {
    const response = await (deps.fetch ?? fetch)(url, { ...init, redirect: 'error',
      signal: deps.signal && init?.signal ? AbortSignal.any([deps.signal, init.signal]) : deps.signal ?? init?.signal })
    if (response.ok && recordUrls.has(String(url))) bodies.set(String(url), response.clone().json().catch(() => null))
    return response
  }
  const rechecked = await checkLeads(alternates.map(item => item.candidate), result.seen, read, 4, judge?.ask)
  for (const [i, lead] of rechecked.entries()) {
    const original = checked[alternates[i].index]
    if (lead.proof_check && !isShown(original)) original.proof_check ??= lead.proof_check
    if (lead.proof !== 'confirmed' || !isShown(lead) || !lead.date || lead.date_source !== 'page') continue
    if (!lead.date_on_page) {
      // Only the exact posting record can supply an otherwise unbound machine-readable date.
      const record = records[i]
      const value = record && record.day(await bodies.get(record.url))
      const timestamp = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN
      const day = new Date(timestamp)
      if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== lead.date) continue
    }
    checked[alternates[i].index] = { ...lead, date_on_page: true }
  }
  return checked
}

function dateProofRank(lead: CheckedLead): number {
  if (!lead.date) return 0
  return lead.proof === 'confirmed' && (lead.date_on_page || (lead.date_proof === 'ats_structured' && lead.date_record_url)) ? 2 : 1
}

function keepsDateAndImprovesContact(candidate: CheckedLead, prior: CheckedLead): boolean {
  return dateProofRank(candidate) >= dateProofRank(prior) && discoveryContactRank(candidate) > discoveryContactRank(prior)
}

// The runner's bare company key is shared within each of the shown and review groups.
const discoveryGroupKey = (lead: CheckedLead) => `${isShown(lead)}:${companyKey(lead.company) || lead.company.toLowerCase()}`
const knownSiteGroups = (leads: CheckedLead[]) => new Set(
  leads.filter(lead => lead.proof !== 'gone' && accountSite(lead.domain)).map(discoveryGroupKey),
)

function discardUnboundRepeats(leads: CheckedLead[], mode: 'exact-proof' | 'known-site' = 'known-site'): CheckedLead[] {
  const boundGroups = mode === 'known-site' ? knownSiteGroups(leads) : null
  const out: (CheckedLead | null)[] = [...leads]
  for (const [index, lead] of leads.entries()) {
    if (accountSite(lead.domain) || lead.proof === 'gone') continue
    const citeSite = accountSite(lead.evidence_url)
    const match = citeSite ? out.findIndex(other => other && other.proof !== 'gone' && accountSite(other.domain) === citeSite &&
      sameDiscoveryProof(other, lead) && (isShown(other) || !isShown(lead))) : -1
    const bound = out[match]
    if (bound) {
      if (isShown(lead) === isShown(bound) && keepsDateAndImprovesContact(lead, bound)) out[match] = { ...lead, domain: bound.domain }
      out[index] = null
      continue
    }
    if (boundGroups?.has(discoveryGroupKey(lead))) out[index] = null
  }
  return out.filter(row => row !== null)
}

function coalesceEnrichedAccounts(leads: CheckedLead[]): CheckedLead[] {
  const out: CheckedLead[] = []
  for (const lead of leads) {
    const match = accountSite(lead.domain) ? out.findIndex(other => sameDiscoveryAccount(other, lead)) : -1
    if (match === -1) { out.push(lead); continue }
    const prior = out[match], shown = isShown(lead), priorShown = isShown(prior)
    // Keep a whole row so selecting a better contact does not splice it onto another citation.
    if (shown !== priorShown ? shown : keepsDateAndImprovesContact(lead, prior)) out[match] = lead
  }
  return out
}

export async function runDiscovery(input: DiscoverInput, budget: DiscoveryBudget, deps: DiscoveryDeps): Promise<DiscoveryRun> {
  const discover = deps.discover ?? discoverLeads, enrich = deps.enrich === undefined ? enrichLeads : deps.enrich
  // The profile limits each pass, while one durable ceiling applies across all passes and enrichment.
  const perPass = searchAllowance(budget.maxSearches ?? input.maxSearches)
  const ceiling = perPass === 0 ? 0 : configuredSearchAllowance(process.env.DAZL_DISCOVER_SEARCHES)
  // GetFoolish/dazl-qa#36: one waiting allowance for the whole run. The scan's claim is not renewed while this run is open, so however many
  // requests the provider refuses for its rate limit, all the waits before sending again add at most this much to the run.
  const api = { apiKey: deps.apiKey, fetch: deps.providerFetch ?? deps.fetch, signal: deps.signal, searchBudget: createSearchBudget(ceiling), retry: { waitBudget: { leftMs: PROVIDER_RETRY_TOTAL_WAIT_MS } } }
  const sized = { ...input, ...(budget.maxSearches !== undefined ? { maxSearches: budget.maxSearches } : {}), ...(budget.maxFetches ? { maxFetches: budget.maxFetches } : {}) }
  const want = budget.wantShown ?? configuredWantShown()
  const usage: Pick<DiscoverUsage, 'usd' | 'searches' | 'requests'> = { usd: 0, searches: 0, requests: 0 }
  const add = (u: Pick<DiscoverUsage, 'usd' | 'searches' | 'requests'>) => { usage.usd = r4(usage.usd + u.usd); usage.searches += u.searches; usage.requests += u.requests }

  const first = await discover(sized, api)
  add(first.usage)
  let parseCounts = first.parse_counts
  const rawJudge = deps.judge === undefined ? signalJudge(api) : deps.judge
  const remaining = () => budget.maxUsd - usage.usd - (rawJudge?.usage.usd ?? 0)
  // GetFoolish/dazl-qa#15: the conditions the request states, read once by rule; each lead's one judge request answers them too.
  const conditions = requestConditions(input.query, input.profile, input.profileCarried)
  const judge = rawJudge && meterSignalJudge(rawJudge, remaining, conditions)
  let emailDropped = 0
  const check = async (result: { leads: DiscoveredLead[]; seen: SeenPage[] }) => {
    // A lead nobody judged on the conditions (no judge, an unread page, a judge that answers only yes or no) has shown none of them.
    const checked = (await checkRunLeads(result, deps, judge)).map(lead => !conditions.length || lead.unconfirmed_conditions || lead.contradicted_conditions?.length ? lead : { ...lead, unconfirmed_conditions: conditions })
    emailDropped += checked.filter((lead, index) => result.leads[index].email && !lead.email).length
    return checked
  }
  let leads = await check(first)
  const seen = [...first.seen]
  const pages = first.seen.map(p => p.url)
  const model = first.model
  let stop = first.stop
  let passes = 1, note = first.note, accountingUncertain = judge?.usage.accountingUncertain === true
  // #2124: the paid discovery/enrich step (not the proof judge) may have been billed without a settleable cost - a distinct, terminal signal.
  let discoveryUncertain = false, providerRefused = false
  const cutShort = new Set<CutShort>()
  let capped = first.stop === 'search_cap'
  // A second pass for different companies, when the first came up short and a pass of the same size still fits the budget.
  const wantsSecond = !accountingUncertain && first.stop !== 'refusal' && first.stop !== 'search_cap' && discardUnboundRepeats(leads).filter(isShown).length < want
  if (wantsSecond && !(first.usage.usd + PEOPLE_PASS_USD <= remaining())) cutShort.add('second_pass_no_room')
  if (wantsSecond && first.usage.usd + PEOPLE_PASS_USD <= remaining()) {
    try {
      const second = await discover({ ...sized,
        excludeAccounts: [...(input.excludeAccounts ?? []), ...first.leads.map(l => ({ company: l.company, company_domain: l.domain }))],
      }, api)
      add(second.usage)
      parseCounts = combineParseDropCounts(parseCounts, second.parse_counts)
      pages.push(...second.seen.map(p => p.url))
      const more = await check({ ...second, leads: second.leads.filter(lead =>
        !leads.some(prior => sameDiscoveryAccount(prior, lead) ||
          (sameDiscoveryProof(prior, lead) && accountSite(prior.domain) === null && accountSite(lead.domain) === null))) })
      seen.push(...second.seen)
      leads = [...leads, ...more]
      passes = 2
      accountingUncertain ||= judge?.usage.accountingUncertain === true
      // Review of PR #2168 (F2168-2): only a search limit was carried over from the second search, so one that was cut off, paused
      // or declined left the run reading as an ordinary end. Each pass's interruption is kept: the first search's end stays the
      // run's `stop` unless it was ordinary, and the second's is recorded beside it.
      if (second.stop === 'search_cap') { capped = true; if (stop === 'end_turn') stop = 'search_cap' }
      else if (second.stop !== 'end_turn') cutShort.add(INTERRUPTED.has(second.stop) ? `second_pass_${second.stop}` as CutShort : 'second_pass_unknown')
      note = second.note ?? note
    } catch (e) {
      // #2124: a SpendRefused is thrown BEFORE the request is sent - nothing was dispatched or billed, so it is a clean refusal, not
      // accounting_uncertain. Only a genuine failure (a request that may have been billed) marks the attempt uncertain.
      // GetFoolish/dazl-qa#48: so is a request the provider refused before running anything (its own error envelope, lib/llm/provider-refusal.ts):
      // it cost nothing, and the run keeps the cost it knows. The search did not happen, which is recorded as an interruption.
      if (e instanceof SpendRefused) cutShort.add('second_pass_refused')
      else if (classifyProviderFailure(e).ran === 'no') { providerRefused = true; cutShort.add('second_pass_unknown') }
      else { accountingUncertain = true; discoveryUncertain = true }
    }
  }
  leads = discardUnboundRepeats(leads, 'exact-proof')
  let enriched = 0
  const wants = (l: CheckedLead) => l.proof !== 'gone' && !l.contradicted_conditions?.length && needsEnrichment(l)
  const boundGroups = knownSiteGroups(leads)
  const defer = (lead: CheckedLead) => Number(!accountSite(lead.domain) && boundGroups.has(discoveryGroupKey(lead)))
  // Shown leads keep their priority (owner, 2026-11-24). Within a tier, only a name-only repeat that would collide at save goes last.
  const todo = leads.filter(wants).sort((a, b) => Number(isShown(b)) - Number(isShown(a)) || defer(a) - defer(b))
  // Review of PR #1690: the pass was only checked once against the run's ceiling, before it started, so a run that had spent nearly
  // all of it could still start a full pass and settle past its reservation (now more likely, with leads in review included). The
  // number of leads the pass may take is what the money left can pay for at a lead's worst case.
  // Review of PR #2168 (F2168-3): `planned` is what the pass would take with money to spare (the profile's own limit is a setting,
  // not a refusal); when the money left pays for fewer than that, the rest are left unlooked-up and the run says so.
  // docs/SPEC.md rule 3: with no limit of its own the pass takes every lead that needs it (it used to stop at a fixed 12); a limit set
  // by the profile (a free-trial budget) or by the operator still applies, and the leads it leaves are counted and said.
  const limit = Math.min(budget.enrichLeads ?? todo.length, configuredEnrichLeads() ?? Infinity)
  const planned = Math.min(todo.length, limit), affordable = Math.floor((remaining() + 1e-9) / PEOPLE_LEAD_USD)
  const maxLeads = Math.min(limit, affordable)
  if (!accountingUncertain && enrich && todo.length && maxLeads <= 0) cutShort.add('people_pass_no_room')
  if (!accountingUncertain && enrich && maxLeads > 0 && affordable < planned) cutShort.add('people_pass_partial_room')
  if (!accountingUncertain && enrich && todo.length && maxLeads > 0 && planned < todo.length) cutShort.add('people_pass_capped')
  // Whatever kept a lead out of the pass (its limit, the money left, a refusal), the number it left is reported with the run.
  let notLookedUp = enrich && !accountingUncertain ? Math.max(0, todo.length - Math.max(0, Math.min(planned, maxLeads))) : 0
  if (!accountingUncertain && enrich && todo.length && maxLeads > 0) {
    try {
      const e = await enrich(todo, { offer: input.offer ?? null, maxLeads, hiring: requestAsksForHiring(input.query, input.reviewedSignals), newLeader: requestAsksForNewLeader(input.query, input.reviewedSignals) }, api)
      add(e.usage)
      providerRefused ||= e.providerRefused === true
      enriched = e.enriched
      accountingUncertain = e.accountingUncertain === true
      // The enrichment pass returns one row per input in that order, even when it could not fill anything.
      const byLead = new Map(todo.map((lead, index) => [lead, e.leads[index]]))
      const sourcePages = [...e.seen, ...seen]
      // Only a new address needs rechecking. The merge keeps an already-proven address and its citation.
      const merged = await Promise.all(leads.map(async lead => {
        const candidate = byLead.get(lead)
        if (!candidate || lead.proof === 'gone') return { lead, dropped: false }
        const updated = { ...lead, ...mergeEnriched(lead, candidate) }
        if (lead.email) return { lead: updated, dropped: false }
        const checked = await checkEmailSource(updated, sourcePages)
        return { lead: checked, dropped: !!updated.email && !checked.email }
      }))
      emailDropped += merged.filter(item => item.dropped).length
      leads = coalesceEnrichedAccounts(merged.map(item => item.lead))
    } catch (e) {
      // #2124: a SpendRefused is thrown BEFORE the request is sent - nothing was dispatched or billed, so it is a clean refusal, not
      // accounting_uncertain. Only a genuine failure (a request that may have been billed) marks the attempt uncertain.
      // GetFoolish/dazl-qa#48: nor is a request the provider refused before running anything (lib/llm/provider-refusal.ts).
      if (e instanceof SpendRefused) { cutShort.add('people_pass_refused'); notLookedUp = todo.length }
      else if (classifyProviderFailure(e).ran === 'no') providerRefused = true
      else { accountingUncertain = true; discoveryUncertain = true }
    }
  }
  if (judge) {
    add({ usd: judge.usage.usd, searches: 0, requests: judge.usage.requests })
    accountingUncertain ||= judge.usage.accountingUncertain === true
  }
  leads = discardUnboundRepeats(leads)
  if (capped && leads.filter(isShown).length < want) cutShort.add('search_cap_short')
  return { pages, leads, ...(providerRefused ? { providerRefused: true } : {}), ...(conditions.length ? { conditions } : {}), ...(cutShort.size ? { cut_short: CUT_SHORT.filter(c => cutShort.has(c)) } : {}), ...(notLookedUp > 0 && cutShort.size ? { people_not_looked_up: notLookedUp } : {}), ...(parseCounts ? { parse_counts: parseCounts } : {}), usd: usage.usd, searches: usage.searches, requests: usage.requests, passes, enriched, emailDropped, stop: accountingUncertain ? 'accounting_uncertain' : stop, model, ...(discoveryUncertain ? { discoveryUncertain: true } : {}),
    note: accountingUncertain ? 'Some research could not be accounted for. Earlier evidence is kept; the full spending reservation remains held.' : note, accountingUncertain }
}
