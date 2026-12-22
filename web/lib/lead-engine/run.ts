// One lead-engine search as a DiscoveryRun (GetFoolish/dazl-qa#24), so the scan lane (lib/scan/runner.ts runDiscoverLane) treats its
// leads, its cost and its ending exactly as it treats the built-in finder's. Used only when the engine is switched on
// (lib/lead-engine/client.ts leadEngineConfig). What this file holds to:
//   - one search per scan: a scan that already has a search id polls it and starts nothing; the id is handed to the caller to save
//     before the first poll, and the start carries the scan's id as an idempotency key;
//   - a lead is shown only when the engine checked its dated reason and found nothing the request asked for unconfirmed. Anything
//     else goes to the person's review saying what was not confirmed. A missing contact detail lowers confidence and hides nothing;
//   - the cost is the engine's measured total, and only when it says nothing was left unmeasured. When it says part is not measured
//     (today: always), or the search had not ended when last read, the cost is uncertain, never a low number. Its estimate of the
//     researchers' work is a floor: it is said as "at least" and never settled;
//   - a search that ended incomplete or stopped, or that this run stopped at its deadline or its spending limit, is a cut-short run;
//   - nothing is logged, and no engine wording about a person leaves this file except the lead itself.
import { createHash } from 'node:crypto'
import { publishedEmail } from '../discover/agent.ts'
import type { CheckedLead } from '../discover/check.ts'
import { CUT_SHORT, type CutShort, type DiscoveryRun } from '../discover/run.ts'
import { LeadEngineError, type LeadEngineClient } from './client.ts'

export const ENGINE_POLL_MS = 10_000
// After asking a search to stop: how long its end is waited for, so the cost read is the final one.
export const ENGINE_STOP_GRACE_MS = 20_000
const STOP_POLL_MS = 4_000
// Polls in a row that may fail (the engine restarting, a network blip) before the run gives up on the search.
const MAX_MISSES = 4
// The engine's own words for a search that is over.
const isEnded = (status: unknown) => status === 'finished' || status === 'incomplete' || status === 'stopped'
const UNCERTAIN_NOTE = 'Some research could not be accounted for. Earlier evidence is kept; the full spending reservation remains held.'

// A stable name for an account at the engine that is not its id here, an address or a person's name.
export const engineCustomer = (accountId: string): string => `acct-${createHash('sha256').update(`dazl-lead-engine\x00${accountId}`).digest('hex').slice(0, 32)}`
// The engine reads one free-text request: what the seller offers, then who they want (its own benchmark writes it the same way).
export function engineRequest(query: string, offer: string | null): string {
  const part = (s: string) => s.trim().replace(/\.+$/, '')
  return `${offer?.trim() ? `I sell: ${part(offer)}. ` : ''}I want: ${part(query)}.`
}

type EngineOwnership = 'yes' | 'stopped' | 'taken_over'

export interface EngineRunOptions {
  customer: string
  request: string
  want: number
  /** The search is stopped once the cost the engine reports reaches this. */
  maxUsd: number
  /** When (ms, by `now`) a search still running is stopped and what exists is returned. */
  deadlineAt: number
  /** The search this scan already started, if any: it is polled and no other is started. */
  searchId?: string | null
  idempotencyKey: string
  /** Called once with a newly started search's id, before the first poll: the caller saves it on the scan. */
  onStarted: (id: string) => void | Promise<void>
  /** Asked before every poll. 'stopped': the scan was ended, so its search is stopped. 'taken_over': another attempt owns the scan and its search. */
  owned?: () => EngineOwnership | Promise<EngineOwnership>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

// mayHaveSpent: false only when the engine itself refused the first start (a 4xx), so no search exists. Everything else may have cost money.
export class LeadEngineFailure extends Error {
  status: number | undefined
  mayHaveSpent: boolean
  abandoned: boolean
  constructor(what: string, status: number | undefined, mayHaveSpent: boolean, abandoned = false) {
    super(`lead_engine_${what}${status === undefined ? '' : `_${status}`}`)
    this.status = status
    this.mayHaveSpent = mayHaveSpent
    this.abandoned = abandoned
  }
}

const r4 = (n: number) => Math.round(n * 10000) / 10000
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null)
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.flatMap(x => (text(x) ? [text(x)!.slice(0, 120)] : [])) : [])
const amount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0
const web = (v: unknown): string | null => {
  const url = typeof v === 'string' ? URL.parse(v.trim()) : null
  return url && (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && url.href.length <= 500 ? url.href : null
}
// A calendar day only when the engine gives one as a day. A date as a page prints it ("March 3, 2026") is not turned into one here.
const day = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null)

// What the engine says a search has cost. Exact only when the engine says nothing was left unmeasured (an explicit empty
// not_measured list; a missing one says nothing): then usd is its measured total. Otherwise the cost is uncertain whatever else it
// sends. Its researcher estimate (at_least_usd) is, in its own words, "a floor, not the cost" and "never part of measured_total":
// it is never settled. It only raises atLeastUsd, the least the search can have cost, which decides when a running search is
// stopped and is what the note may say as "at least".
export function engineSpend(view: Record<string, unknown>): { usd: number; atLeastUsd: number; uncertain: boolean } {
  const spent = obj(view.spent_usd), estimate = obj(view.researcher_estimate)
  const measured = spent && amount(spent.measured_total) ? spent.measured_total : null
  const rest = estimate && amount(estimate.at_least_usd) ? estimate.at_least_usd : null
  const allMeasured = !!spent && Array.isArray(spent.not_measured) && spent.not_measured.length === 0
  return { usd: r4(measured ?? 0), atLeastUsd: r4((measured ?? 0) + (rest ?? 0)), uncertain: measured === null || !allMeasured }
}

// One engine lead as the lane's CheckedLead, from either view: the operator's stored record (person an object, `checks`,
// `unconfirmed_requirements`) or the row a customer token is shown (`person` a name, `not_confirmed`, `missing`). null: no page to cite.
export function engineLead(raw: unknown): CheckedLead | null {
  const o = obj(raw)
  const company = o && text(o.organisation)
  if (!o || !company) return null
  const p = obj(o.person), checks = obj(o.checks), checked = obj(checks?.reason), reason = obj(o.reason), fit = obj(o.fit)
  const personUrl = web(p ? p.url : o.person_page)
  const quote = reason ? text(reason.quote) : null, reasonUrl = reason ? web(reason.url) : null
  // The reason as the engine checked it: its words on its page. A reason the engine marks stale is not one.
  const cited = quote && reasonUrl && checked?.stale !== true && (!checked || checked.ok === true) ? { quote, url: reasonUrl } : null
  const hasReason = cited !== null
  const lacks = strings(o.unconfirmed_requirements ?? o.not_confirmed)
  // The stored record without the key: the engine's reviewer did not assess the request's conditions, which is not "all shown".
  if (checks && !('unconfirmed_requirements' in o)) lacks.push('the conditions in the request (not assessed)')
  const evidence_url = cited?.url ?? web(fit?.url) ?? personUrl
  if (!evidence_url) return null
  // 'hot' is the engine's own word for a lead whose reason its reviewer judged recent, real and bearing on the need. A reason that
  // is on its page but was not graded that way is evidence, not a reason to make contact now: such a lead waits for review.
  const hot = o.grade === 'hot'
  const confirmed = hasReason && hot && lacks.length === 0
  const date = hasReason ? day(checked?.date_iso) ?? day(reason?.date) ?? day(reason?.date_text) : null
  const printed = !!date && checked?.date_printed === true && checked?.date_certain !== false
  const ok = (k: string) => obj(checks?.[k])?.ok === true
  // checks.email.ok is also true for an address the engine only guessed from a pattern (basis derived_pattern, which its own
  // customer view calls an unconfirmed guess). Only one it found published, or confirmed with the mail server, counts as a contact.
  const mail = obj(checks?.email)
  const emailKnown = ok('email') && (mail?.basis === 'published' || mail?.basis === 'derived_confirmed')
  // Carried only as the built-in finder carries one (lib/discover/agent.ts publishedEmail): an address together with the page that
  // prints it. The engine gives that page for a published address alone, having read the address on it beside the person.
  const email = mail && ok('email') && mail.basis === 'published' ? publishedEmail(mail.address, mail.page) : { email: null, email_source_url: null }
  const complete = checks ? emailKnown && ok('phone') && ok('profile') : strings(o.missing).length === 0
  const whyFit = text(o.why_fit)
  const why = [whyFit, lacks.length ? `Not confirmed: ${lacks.join('; ')}.` : null, !hasReason ? 'No dated reason was confirmed for this organisation.' : hot ? null : 'The reason was not graded as a recent reason to make contact.'].filter(Boolean).join(' ')
  const person = text(p ? p.name : o.person)
  return {
    company: company.slice(0, 150), domain: text(o.organisation_domain)?.toLowerCase() ?? null,
    signal: (cited?.quote ?? text(fit?.quote) ?? whyFit ?? 'No dated reason was confirmed for this organisation.').slice(0, 500),
    signal_date: date, evidence_url, evidence_quote: cited?.quote ?? text(fit?.quote),
    person, title: person ? text(p ? p.role : o.role) : null, person_source_url: person ? personUrl : null,
    // Not carried: the engine's profile, and its phone (checks.phone has the number and its page, but a discovered lead has no
    // field for a phone; the contact crawl still looks for one). An address the engine derived has no page and is never carried.
    linkedin_url: null, ...email,
    confidence: !confirmed ? 'low' : complete ? 'high' : 'medium',
    why: why.slice(0, 600),
    proof: hasReason ? 'confirmed' : 'unseen', proof_read_by: hasReason ? 'dazl' : null, quote_on_page: hasReason, signal_seen: confirmed, claim_lacks: lacks,
    date_on_page: printed, page_age: null, date, date_source: date ? 'page' : null,
  }
}

export async function runLeadEngine(client: LeadEngineClient, opts: EngineRunOptions): Promise<DiscoveryRun> {
  const now = opts.now ?? Date.now, sleep = opts.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)))
  const statusOf = (e: unknown) => (e instanceof LeadEngineError ? e.status : undefined)
  let requests = 0
  let id = opts.searchId ?? null
  const tryStop = async (): Promise<boolean> => { if (!id) return false; try { requests++; await client.stop(id); return true } catch { return false } }
  if (!id) {
    // A start that got no answer, an unreadable one or a 5xx may have started a search nobody knows the id of. It is asked once
    // more: the idempotency key makes the engine return that search rather than start another, and with its id every later
    // give-up path can stop it. Only a 4xx on the first attempt proves that no search exists; one that follows an unclear
    // attempt does not. Two unclear attempts leave a search that may exist and cannot be stopped from here.
    let unclear = false
    for (let attempt = 1; !id; attempt++) {
      try { requests++; id = await client.start({ customer: opts.customer, request: opts.request, want: opts.want, idempotencyKey: opts.idempotencyKey }) }
      catch (e) {
        const status = statusOf(e)
        const refused = status !== undefined && status >= 400 && status < 500
        if (!refused && attempt === 1) { unclear = true; continue }
        throw new LeadEngineFailure('start', status, unclear || !refused)
      }
    }
    // A search nobody recorded could be started a second time by a retry: it is stopped rather than left running unrecorded.
    try { await opts.onStarted(id) } catch (e) { await tryStop(); throw e }
  }
  let view: Record<string, unknown> | null = null
  let misses = 0, why: CutShort | null = null, askedAt = 0, stopFailed = false
  for (;;) {
    const own = opts.owned ? await opts.owned() : 'yes'
    if (own !== 'yes') {
      if (own === 'stopped') await tryStop()
      throw new LeadEngineFailure('abandoned', undefined, true, true)
    }
    try { requests++; view = await client.view(id); misses = 0 }
    catch (e) {
      const status = statusOf(e)
      const refused = status === 401 || status === 403 || status === 404
      // Past the deadline there is no time left to wait a failing engine out.
      if (refused || ++misses >= MAX_MISSES || now() >= opts.deadlineAt) {
        // Whatever the engine last answered, the search is asked to stop before the run gives up on it.
        await tryStop()
        throw new LeadEngineFailure('view', status, true)
      }
      await sleep(ENGINE_POLL_MS)
      continue
    }
    if (isEnded(view.status)) break
    if (why && (stopFailed || now() >= askedAt + ENGINE_STOP_GRACE_MS)) break
    if (!why) {
      why = engineSpend(view).atLeastUsd >= opts.maxUsd ? 'engine_spend_limit' : now() >= opts.deadlineAt ? 'engine_deadline' : null
      if (why) { stopFailed = !(await tryStop()); askedAt = now(); if (stopFailed) break }
    }
    await sleep(why ? STOP_POLL_MS : ENGINE_POLL_MS)
  }
  if (!view) throw new LeadEngineFailure('view', undefined, true)
  const status = String(view.status), ended = isEnded(status)
  if (ended && !Array.isArray(view.leads)) throw new LeadEngineFailure('view', undefined, true)
  const listed = Array.isArray(view.leads) ? view.leads : []
  const leads = listed.flatMap(l => { const lead = engineLead(l); return lead ? [lead] : [] })
  const spend = engineSpend(view)
  // A search still running when last read has no final cost, whatever it has reported so far.
  const accountingUncertain = spend.uncertain || !ended
  const cut = new Set<CutShort>()
  if (status === 'incomplete') cut.add('engine_incomplete')
  if (status === 'stopped' && !why) cut.add('engine_stopped')
  if (why && status !== 'finished') cut.add(why)
  const leftOut = listed.length - leads.length
  const notes = [
    ...(accountingUncertain ? [UNCERTAIN_NOTE] : []),
    ...(spend.uncertain && spend.atLeastUsd > 0 ? [`The search cost at least US$${spend.atLeastUsd.toFixed(2)}; part of its work is not measured, so that is not its cost.`] : []),
    ...(stopFailed ? ['The search could not be stopped and may still be running.'] : []),
    ...strings(view.problems).map(p => `Engine: ${p}`),
    ...(leftOut > 0 ? [`${leftOut} lead${leftOut === 1 ? '' : 's'} with no page to cite ${leftOut === 1 ? 'was' : 'were'} left out.`] : []),
  ]
  return { pages: [], leads, ...(cut.size ? { cut_short: CUT_SHORT.filter(c => cut.has(c)) } : {}), usd: spend.usd, searches: 0, requests, passes: 1, enriched: 0, emailDropped: 0,
    stop: accountingUncertain ? 'accounting_uncertain' : status === 'finished' ? 'end_turn' : `engine_${status}`, model: 'lead-engine', note: notes.length ? notes.join(' ') : null, accountingUncertain }
}
