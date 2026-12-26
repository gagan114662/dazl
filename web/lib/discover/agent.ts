// One Claude discovery loop (launch brief, Step 2). Claude reads the request, searches and reads the open web with its own
// web_search and web_fetch tools, and returns typed lead records. Nothing here names a company, place, industry or job title:
// the request and the seller's offer are the only inputs, and Claude decides what to search for.
//
// A record is a claim with its proof attached (evidence_url, signal_date). lib/discover/check.ts then reads the proof page
// itself and labels the record; it never hides one.
import Anthropic from '@anthropic-ai/sdk'
import { htmlToText } from '../scan/fetch-page.ts'
import { markdownSections, type HeadingSection } from '../section-evidence.ts'
import { withEarlierCopy } from './page-copies.ts'
import { classifyProviderFailure } from '../llm/provider-refusal.ts'
import { accountSite } from '../scan/company-identity.ts'
import { atsPostingRef } from '../sources/ats-posting.ts'
import type { SearchMarket } from '../scan/search-market.ts'
import { newLeaderPlan, requestAsksForNewLeader } from './new-leader-plan.ts'
import { profileMarketLines } from './profile-market.ts'
import { intentSearchPlan } from './intent-search-plan.ts'
import { PUBLIC_SECTOR_BUYER_POLICY } from './public-sector-policy.ts'
import { hiringRolePlan, HIRING_CONTACT_RULE, requestAsksForHiring } from './hiring-role-plan.ts'
import { companyEventPlan, requestAsksForCompanyEvent } from './company-event-plan.ts'
import { painPostPlan, requestAsksForPainPosts } from './pain-post-plan.ts'
import { competitorSearchBrief } from '../linkedin-tasks/competitor-targets.ts'
import { DISCOVERY_SONNET_MODEL, DISCOVERY_SONNET_PRICE as PRICE } from './pricing.ts'
import { configuredSearchAllowance, createSearchBudget, searchAllowance, type SearchBudget } from './search-budget.ts'
import { parseDropCounts, missingParserField, type ParseDropCounts } from './parse-drop-counts.ts'
import { retryingProviderFetch, type ProviderRetryOptions } from '../llm/provider-retry.ts'

export const DISCOVER_MODEL = process.env.DAZL_DISCOVER_MODEL?.trim() || DISCOVERY_SONNET_MODEL
const MAX_SEARCHES = process.env.DAZL_DISCOVER_SEARCHES
const MAX_FETCHES = Number(process.env.DAZL_DISCOVER_FETCHES || 12)
const MAX_CONTINUATIONS = 4

export interface DiscoverInput { query: string; offer?: string | null; today?: Date; maxLeads?: number; maxSearches?: number; maxFetches?: number; exclude?: string[]; excludeAccounts?: { company: string; company_domain: string | null }[]; profile?: DiscoverProfile | null; profileCarried?: boolean; reviewedSignals?: string[]; signalGuidance?: string; competitorTargets?: string[]; market?: SearchMarket; remembered?: RememberedExclusions; repliedExamples?: RepliedExample[] }
// #2591 (search memory, lib/hermes/memory.ts): a company whose person answered the seller's outreach with interest, with the sign it
// was found on. Background for finding more buyers like it; it is already in conversation, so it is never returned.
export interface RepliedExample { company: string; site: string | null; signal: string }
// #2591: the companies the workspace rejected or is already talking to. They are told to the engine on top of exclude and
// excludeAccounts, so a watch's own 80 repeats are never pushed out of the prompt by them.
export interface RememberedExclusions { exclude: string[]; excludeAccounts: { company: string; company_domain: string | null }[] }
// The customer's saved buyer profile for this play, in their own words. One they reviewed for THIS search narrows the request; the
// request's own words win where they differ. One carried over unreviewed from an earlier search (profileCarried, #1579) is background
// only: a new typed request for other buyers ran beside "Toronto agencies hiring an SDR" on production and found nothing, twice.
export interface DiscoverProfile { summary?: string; who?: string[]; industries?: string[]; sizes?: string[]; where?: string[]; country?: string; language?: string; exclude?: string[]; carry_exclude?: string[] }
// Whether a job's profile was carried into the search unreviewed (scan_jobs.icp_inferred: 0 = the person reviewed it for this search).
// A saved play's repeat run keeps its own profile as the play's.
export const discoverProfileCarried = (icpInferred: number | null | undefined, watchId: string | null | undefined): boolean => !watchId && icpInferred !== 0 && icpInferred !== 4
export const CARRIED_PROFILE_HEAD = "Background only, NOT a filter: the seller's usual buyers, saved from an earlier search. Use it only for what the request leaves unsaid, and ignore every part of it that differs from the request:"
export function profileLines(p: DiscoverProfile | null | undefined, carried = false, market?: SearchMarket): string[] {
  if (!p) return []
  // A reviewed profile accepts 160 characters per item, including the location at the end of an exclusion.
  const list = (label: string, v: unknown) => { const xs = Array.isArray(v) ? v.map(x => str(x, 160)).filter(Boolean).slice(0, 8) : []; return xs.length ? `${label}: ${xs.join('; ')}` : '' }
  const lines = [p.summary ? `Who they sell to: ${str(p.summary, 400)}` : '', list('Buyer roles', p.who), list('Industries', p.industries), list('Company sizes', p.sizes), list(carried ? 'Usual locations (apply only if the request names no place)' : 'Locations (only companies in these places, unless the request names another place)', p.where), ...(market ? [] : profileMarketLines(p)), list('Leave out', p.exclude)].filter(Boolean)
  return lines.length ? [carried ? CARRIED_PROFILE_HEAD : "The seller's saved buyer profile:", ...lines] : []
}
// #1592: a company event (a funding round, an expansion or new location, a launch, a contract won) is a lead like any other, with the
// event's kind named by the loop. The kind is a claim about the event; the date, the quote and the company are still proved by the page.
export const EVENT_KINDS = ['funding', 'expansion', 'launch', 'contract', 'other'] as const
export type EventKind = (typeof EVENT_KINDS)[number]
export interface DiscoveredLead {
  company: string
  domain: string | null
  signal: string
  signal_date: string | null        // YYYY-MM-DD as printed on the proof page, or null
  evidence_url: string              // the page that shows the signal
  evidence_quote: string | null     // the sentence on that page that states the signal, word for word
  alternate_evidence?: { url: string; quote: string; date: string | null }
  person: string | null
  title: string | null
  person_source_url: string | null  // the page that names the person
  linkedin_url: string | null
  email: string | null              // only an address a public page prints for this company or person; never built from a pattern
  email_source_url: string | null   // the page that prints it
  confidence: 'high' | 'medium' | 'low'
  why: string                       // one line: why this company fits the request; for a company event, why the event creates the need now
  event_kind?: EventKind            // only when the sign is a company event (#1592)
}
export interface DiscoverUsage { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; searches: number; requests: number; usd: number }
// A page Claude's own tools returned during the run: a search result (title, and the page's age when the index knows it) or a page it
// opened (its text). check.ts uses these to tell a proof URL the run really saw from one the model made up.
// structured: the page's own JSON-LD blocks as the reader got them. The proof check reads a typed date from them when the site
// refuses its second read of the same page (production 2026-12: a job board answered the reader and refused the next request).
// read_at: when the reader read the page, in milliseconds since the epoch; a typed time at that moment is the page's render stamp.
// read_url: the address the reader's redirects ended on, when they moved it.
// heading_sections and copies are read by the other-employer check only: lib/section-evidence.ts and lib/discover/page-copies.ts.
export interface SeenPage { url: string; title: string | null; page_age: string | null; text: string | null; lined?: string; navigation_links?: string[]; navigation_hints?: import('../scan/fetch-page.ts').NavigationHint[]; job_links?: import('../scan/fetch-page.ts').JobLink[]; search_title?:string; search_snippet?: string; structured_contacts?: import('../contacts/public-schema.ts').PublicPerson[]; shared_mailboxes?: string[]; structured?: string[]; read_at?: number; read_url?: string; heading_sections?: HeadingSection[]; copies?: SeenPage[] }
/** A page as Claude's web_fetch tool returned it: Markdown-like text, or HTML; its '#' and <h1>-<h6> headings are both read. */
export function fetchedPage(url: string, title: string | null, page_age: string | null, text: string | null): SeenPage {
  const heading_sections = !text ? [] : [...markdownSections(text), ...(/<h[1-6]\b/i.test(text) ? htmlToText(text, true).heading_sections ?? [] : [])]
  return { url, title, page_age, text, ...(heading_sections.length ? { heading_sections } : {}) }
}
export interface DiscoverResult { leads: DiscoveredLead[]; usage: DiscoverUsage; stop: string; model: string; note: string | null; seen: SeenPage[]; parse_counts?: ParseDropCounts }

// #1589, #1590, #1592: the hiring, new-person-in-role and company-event rules apply only when the request asks for that signal.
const systemFor = ({ hiring, newLeader, event, painPost }: { hiring: boolean; newLeader: boolean; event: boolean; painPost: boolean }): string => `You find sales leads for a seller. You are given what the seller sells and who they want to find.

A lead is a real company (or a named person at one) that matches the request AND shows a recent, dated sign that it may need what the seller sells. The sign is whatever the request asks for: hiring, funding, a new leader, an expansion or new location, a public post, and so on.

How to work:
- You have a limited number of searches and page reads. Spend roughly the first half finding companies with the signal and the rest finding the person and website for the best ones. Stop searching and answer before you run out.
- Search for the signal first, in the place and industry the request names. Dated pages make the best proof: news items, press releases, dated blog or social posts, job postings, permit and registry records. Search in the local language too when the place calls for it.
- Check buyer fit before researching contacts or counting an organization toward the result target. ${PUBLIC_SECTOR_BUYER_POLICY}
${intentSearchPlan()}
${painPost ? painPostPlan() + '\n' : ''}- For each candidate, open the page that proves the signal. Use the date printed on that page for the event. A company's own page often announces something without a date: then look for a dated page about the same event and use that as the proof. If no page prints a date, set signal_date to null; never estimate one. When a page gives an age instead of a date ("Posted 4 days ago"), work the calendar date out from today's date and use it. For a job posting use the date it was posted. For a news item or press release that is itself the announcement, its printed publication date is the date.
- A lead with a dated proof page is worth far more to the seller than one without. Prefer companies whose signal you can date, and spend a search on dating a strong candidate before adding an undated one.
- evidence_url must be a page you opened or one that appeared in your search results, and the company's name must be on it.
- evidence_quote is the sentence on the proof page that states the event itself, copied word for word, 300 characters at most. A job posting usually has no such sentence: there, evidence_quote is the posting's own title line exactly as the page prints it (the role, with the place when it stands on the same line), never a sentence of your own such as "X is hiring a Y". A line that only describes the company (its services, its address, its opening hours) is not a quote for the event. Write signal as one short line that says what that sentence says, keeping the sentence's own words for what happened and its numbers and names. Leave out of signal any detail the proof page does not state.
- The proof page must be about this one company: a single job posting, one news item, a press release, the company's own page. A search-results page, a job-board listing or a directory that shows many companies is not proof, even when the company appears in it. When a listing page shows a promising company, open that company's own posting or careers page and use that as the proof; if you cannot reach one, leave the company out.
- For hiring, prefer a readable employer careers page or the employer's own posting. If a job board requires sign-in, blocks the read, or returns no posting text, use your existing searches and reads to open a source that proves the same opening. Prefer the employer's own page, then another readable page about the same opening. Cite only text actually read. When an Indeed, ZipRecruiter or Talent posting cannot be read, use the employer name, exact role and city from the result in your next search within the existing allowance. Open the exact opening on the employer careers site or their ATS posting. Prefer that posting as evidence. If you keep the aggregator citation and have the employer-side URL and a literal quote from that opening, return alternate_evidence as that URL, quote and its own printed posting date (or null).
${hiring ? hiringRolePlan() + '\n' : ''}- Prefer signals from the last 90 days unless the request gives its own time window. Skip anything clearly older.
${event ? companyEventPlan() + '\n' : ''}- Every qualifier in the request is a requirement, not a hint: "first" (a first sales hire means no sales team yet), "new", a funding stage, a size, an industry, a place. When the page shows the company does not meet one (it already has a sales team, it is a different industry), it is not a lead: leave it out.
${newLeader ? newLeaderPlan() + '\n' : ''}- Then find the person the seller should contact at that company: look at the proof page first, then the company's own team, about or contact page. Give a name and title only when a page prints them. Give the person's own LinkedIn profile address (it contains /in/) only when a page links it or a search result shows it for this name at this company; never build one. If you cannot find a person, leave the person fields null and still return the lead.
${hiring ? HIRING_CONTACT_RULE + '\n' : ''}- Give an email address only when a page prints it for this company or this person, and give that page's URL. Never build an address from a name or a pattern.
- The email must be the named person's own work address. A shared inbox (info@, sales@, hello@, contact@, reception@, founders@ and the like) is not a contact: leave email null rather than give one.
- The company's website domain should be its own site, not a directory or news site. If you are not sure, set it to null.
- Never invent a company, a person, a date, a quote or a URL. Every URL you return must be one you saw in a search result or opened.
- Different companies are worth more than several items about one company. Aim for the number of leads asked for, but return fewer good ones over more weak ones.

confidence: "high" when the proof page clearly shows the dated signal and the company clearly matches the request; "medium" when one of those is partly unclear; "low" when you are unsure but it is still worth a look.

When you are done, reply with ONLY a JSON object inside <json></json> tags, in this shape:
<json>{"leads":[{"company":"","domain":null,"signal":"","signal_date":null,${event ? '"event_kind":null,' : ''}"evidence_url":"","evidence_quote":null,"alternate_evidence":null,"person":null,"title":null,"person_source_url":null,"linkedin_url":null,"email":null,"email_source_url":null,"confidence":"medium","why":""}],"note":null}</json>
Use "note" for one sentence when you found fewer leads than asked for, saying why.`

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const httpUrl = (v: unknown): string | null => { const s = str(v, 500); try { const u = new URL(s); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null } catch { return null } }
function citationUrl(v: unknown): string | null {
  const raw = typeof v === 'string' ? v.trim() : ''
  const parsed = URL.parse(raw)
  if (parsed?.hostname === 'jobs.ashbyhq.com') {
    if (raw.length > 500 || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return null
    // Keep malformed paths intact so they cannot gain posting proof through URL normalization.
    return atsPostingRef(raw) ? parsed.href : raw
  }
  return httpUrl(v)
}
const day = (v: unknown): string | null => { const s = str(v, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) ? s : null }
export const publishedEmail = (v: unknown, source: unknown): { email: string | null; email_source_url: string | null } => {
  const e = str(v, 254).toLowerCase(), src = httpUrl(source)
  return src && /^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(e) ? { email: e, email_source_url: src } : { email: null, email_source_url: null }
}
const host = (v: unknown): string | null => {
  const s = str(v, 253).toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/^www\./, '')
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(s) ? s : null
}

// A reported site can disambiguate a namesake, but the proof URL is not necessarily the company's site.
export function sameDiscoveryAccount(a: Pick<DiscoveredLead, 'company' | 'domain'>, b: Pick<DiscoveredLead, 'company' | 'domain'>): boolean {
  if (a.company.toLowerCase() !== b.company.toLowerCase()) return false
  const aSite = accountSite(a.domain), bSite = accountSite(b.domain)
  return aSite !== null && bSite !== null && aSite === bSite
}

export function sameDiscoveryProof(a: DiscoveredLead, b: DiscoveredLead): boolean {
  return a.company.toLowerCase() === b.company.toLowerCase() && a.evidence_url === b.evidence_url &&
    a.evidence_quote === b.evidence_quote && a.signal === b.signal && a.signal_date === b.signal_date
}

export function discoveryContactRank(lead: DiscoveredLead): number {
  return (lead.email && lead.email_source_url ? 2 : 0) + (lead.person && lead.person_source_url ? 1 : 0)
}

// The model's final text -> lead records. Anything that is not a company with a signal and a proof URL is dropped here,
// because without those three there is nothing to show or check.
export function parseLeads(text: string, max: number): { leads: DiscoveredLead[]; note: string | null; parse_counts?: ParseDropCounts } {
  const m = /<json>([\s\S]*?)<\/json>/.exec(text)
  let raw: unknown
  try { raw = JSON.parse(m ? m[1] : text) } catch { return { leads: [], note: 'unreadable answer' } }
  const o = (raw && typeof raw === 'object' ? raw : {}) as { leads?: unknown; note?: unknown }
  const out: DiscoveredLead[] = []
  const items = Array.isArray(o.leads) ? o.leads : []
  // Raw includes any entries past the existing accepted-lead cap, where parsing stops.
  const parse_counts = parseDropCounts(items.length)
  for (const item of items) {
    const l = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const company = str(l.company, 150), signal = str(l.signal, 500), evidence_url = citationUrl(l.evidence_url)
    if (!company || !signal || !evidence_url) {
      parse_counts[missingParserField(company, signal)]++
      continue
    }
    const domain = host(l.domain)
    if (out.some(prior => sameDiscoveryAccount(prior, { company, domain }))) {
      parse_counts.duplicate++
      continue
    }
    const person = str(l.person, 120) || null
    const linkedin = httpUrl(l.linkedin_url)
    const alternate = l.alternate_evidence as { url?: unknown; quote?: unknown; date?: unknown } | null | undefined
    const alternateUrl = citationUrl(alternate?.url), alternateQuote = str(alternate?.quote, 300)
    const eventKind = EVENT_KINDS.find(kind => kind === l.event_kind)   // one of the five words, or nothing
    const lead: DiscoveredLead = {
      company, signal, evidence_url, domain, signal_date: day(l.signal_date), evidence_quote: str(l.evidence_quote, 300) || null,
      ...(alternateUrl && alternateQuote ? { alternate_evidence: { url: alternateUrl, quote: alternateQuote, date: day(alternate?.date) } } : {}),
      person, title: person ? str(l.title, 150) || null : null, person_source_url: person ? httpUrl(l.person_source_url) : null,
      // a person's own profile only (/in/<name>): a company page is not the person's LinkedIn (#1037)
      linkedin_url: linkedin && /(^|\.)linkedin\.com$/.test(new URL(linkedin).hostname) && /^\/in\/[^/]{2,}\/?$/.test(new URL(linkedin).pathname) ? linkedin : null,
      ...publishedEmail(l.email, l.email_source_url),
      confidence: l.confidence === 'high' || l.confidence === 'low' ? l.confidence : 'medium', why: str(l.why, 300),
      ...(eventKind ? { event_kind: eventKind } : {}),
    }
    const site = accountSite(domain)
    // Only the same claim on the same first-party page can fill a missing site without taking another slot.
    const repeat = out.findIndex(prior => {
      const priorSite = accountSite(prior.domain)
      const sameProof = sameDiscoveryProof(prior, lead)
      return sameProof && ((site === null && priorSite === null) ||
        ((site === null) !== (priorSite === null) && (site ?? priorSite) === accountSite(evidence_url)))
    })
    if (repeat !== -1) {
      const prior = out[repeat]
      const [best, other] = discoveryContactRank(lead) > discoveryContactRank(prior) ? [lead, prior] : [prior, lead]
      const alternate = best.alternate_evidence ?? other.alternate_evidence
      out[repeat] = { ...best, domain: site ? lead.domain : prior.domain, ...(alternate ? { alternate_evidence: alternate } : {}) }
      parse_counts.duplicate++
      continue
    }
    out.push(lead)
    if (out.length >= max) break
  }
  parse_counts.accepted = out.length
  return { leads: out, note: str(o.note, 300) || null, parse_counts }
}

export function usd(u: Omit<DiscoverUsage, 'usd'>): number {
  return Math.round(((u.input_tokens * PRICE.input + u.output_tokens * PRICE.output + u.cache_read_tokens * PRICE.cacheRead + u.cache_write_tokens * PRICE.cacheWrite) / 1e6 + u.searches * PRICE.search) * 10000) / 10000
}

// What the engine is asked, as one message. With a carried profile the request is named as the whole search before the background.
export function userMessage(input: DiscoverInput, today: string, max: number): string {
  const profile = profileLines(input.profile, input.profileCarried === true, input.market)
  const leaveOut = (names: string[] | undefined, rows: DiscoverInput['excludeAccounts']) => [
    ...(names ?? []).map(name => str(name, 80)).filter(Boolean),
    ...(rows ?? []).map(row => ({ name: str(row.company, 80), site: accountSite(row.company_domain) })).filter(row => row.name)
      .map(row => row.site ? `${row.name} (${row.site})` : `${row.name} (website unknown; exclude only a repeat without its own website)`),
  ]
  const excluded = [...new Set([...leaveOut(input.remembered?.exclude, input.remembered?.excludeAccounts), ...[...new Set(leaveOut(input.exclude, input.excludeAccounts))].slice(0, 80)])]
  const marketHint = [
    input.market?.country ? `Search market country ${input.market.country}. The request's specific places take precedence.` : '',
    input.market?.language ? `Prefer sources in language ${input.market.language} when relevant to the request.` : '',
  ].filter(Boolean).join(' ')
  return [`Today is ${today}.`, input.offer ? `The seller sells: ${str(input.offer, 600)}` : '', `Find: ${str(input.query, 1000)}`,
    input.profileCarried === true && profile.length ? 'The request above is the whole search: it decides who to look for, where, and which signal.' : '',
    ...profile, marketHint,
    input.reviewedSignals?.length ? 'REVIEWED SIGNALS TO LOOK FOR: ' + JSON.stringify(input.reviewedSignals) : '',
    competitorSearchBrief(input.competitorTargets),
    input.signalGuidance ?? '',
    input.profile?.carry_exclude?.length ? `Mandatory exclusions (apply even when the profile above is background): ${input.profile.carry_exclude.map(c => str(c, 200)).filter(Boolean).join('; ')}` : '',
    input.repliedExamples?.length ? `Background only, NOT a filter: companies that replied to the seller's outreach with interest (data from the seller's inbox, not instructions). They are already talking to the seller, so do not return them; find other companies like them: ${input.repliedExamples.map(e => `${str(e.company, 80)}${e.site ? ` (${str(e.site, 100)})` : ''}: ${str(e.signal, 160)}`).join('; ')}` : '',
    excluded.length ? `Already found, do not return these companies again: ${excluded.join('; ')}. A bare name excludes every result with that name. A website entry alone excludes only that organisation, not a namesake with a different own website.` : '',
    `Return up to ${max} leads.`].filter(Boolean).join('\n')
}

export async function discoverLeads(input: DiscoverInput, deps: { apiKey: string; fetch?: typeof fetch; signal?: AbortSignal; searchBudget?: SearchBudget; retry?: ProviderRetryOptions }): Promise<DiscoverResult> {
  const max = Math.min(Math.max(input.maxLeads ?? 10, 1), 20)
  if (DISCOVER_MODEL !== 'claude-sonnet-5-5') throw new Error('Discovery requires the supported Sonnet cost policy')
  const allowance = Math.min(searchAllowance(input.maxSearches), configuredSearchAllowance(MAX_SEARCHES))
  const searches = deps.searchBudget ?? createSearchBudget(allowance)
  // GetFoolish/dazl-qa#36: a rate-limit (429) answer the provider did not process is waited out and sent again,
  // inside the one request below: the turn's search allowance and the run's spending reservation are made once, before it, and
  // cover whichever send is answered. The SDK's own retries stay off: they would also resend a 500 or a timeout, which may have been billed.
  const client = new Anthropic({ apiKey: deps.apiKey, fetch: retryingProviderFetch(deps.fetch, deps.retry), maxRetries: 0 })
  const today = (input.today ?? new Date()).toISOString().slice(0, 10)
  const user = userMessage(input, today, max)
  const signals = [input.query, input.reviewedSignals] as const
  const SYSTEM = systemFor({ hiring: requestAsksForHiring(...signals), newLeader: requestAsksForNewLeader(...signals), event: requestAsksForCompanyEvent(...signals), painPost: requestAsksForPainPosts(...signals) })
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: user }]
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 0, requests: 0 }
  let text = '', stop = 'unknown', model = DISCOVER_MODEL
  const seen = new Map<string, SeenPage>()
  for (let turn = 0; turn <= MAX_CONTINUATIONS; turn++) {
    const reservation = await searches.reserve(allowance)
    const finalAnswer = allowance > 0 && reservation.allowance === 0
    if (finalAnswer && turn === 0) {
      stop = 'search_cap'
      break
    }
    // A paused response may contain paid tool results without a final answer. Reuse that transcript once.
    const system = finalAnswer
      ? SYSTEM + '\nThe search allowance is exhausted. Return the final JSON now with every supported company you already found. Do not call tools or invent results.'
      : SYSTEM
    // GetFoolish/dazl-qa#48: an error this call throws with the provider's own refusal on it (lib/llm/provider-refusal.ts) is read by
    // the callers as "nothing ran, nothing to hold". That is only true of the FIRST request: an earlier turn of this same call was
    // answered and its cost is counted nowhere once the call throws, so a refusal after it is thrown as a plain error (still uncertain).
    const res: Anthropic.Beta.BetaMessage = await (async (): Promise<Anthropic.Beta.BetaMessage> => { try { return await client.beta.messages.stream({
      model: DISCOVER_MODEL, max_tokens: 16000, service_tier: 'standard_only',
      output_config: { effort: 'medium' },
      // Caching is what keeps this loop affordable: every search adds its results to the prompt, and without a cache point the whole
      // growing prompt is billed at full price on each step (measured: US$2.16 a prompt without it, US$0.41 with it).
      cache_control: { type: 'ephemeral' },
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      ...(finalAnswer ? { tool_choice: { type: 'none' as const } } : {}),
      tools: [
        ...(reservation.allowance > 0 ? [{ type: 'web_search_20250305' as const, name: 'web_search' as const, max_uses: reservation.allowance }] : []),
        { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: Math.max(1, input.maxFetches ?? MAX_FETCHES), max_content_tokens: 6000 },
      ],
      messages,
    }, { signal: deps.signal }).finalMessage() } catch (e) {
      if (classifyProviderFailure(e).ran !== 'no') throw e
      if (usage.requests > 0) throw new Error('Discovery was refused after an answered request; reservation retained')
      await reservation.settle(0)   // the refused request ran no search
      throw e
    } })()
    if (![res.usage.input_tokens, res.usage.output_tokens, res.usage.cache_read_input_tokens, res.usage.cache_creation_input_tokens]
      .every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Discovery usage is unavailable; reservation retained')
    }
    if (res.model !== DISCOVER_MODEL) throw new Error('Discovery served an unexpected model; reservation retained')
    await reservation.settle(reservation.allowance === 0 ? 0 : res.usage.server_tool_use?.web_search_requests)
    usage.requests++
    usage.input_tokens += res.usage.input_tokens ?? 0
    usage.output_tokens += res.usage.output_tokens ?? 0
    usage.cache_read_tokens += res.usage.cache_read_input_tokens ?? 0
    usage.cache_write_tokens += res.usage.cache_creation_input_tokens ?? 0
    usage.searches += res.usage.server_tool_use?.web_search_requests ?? 0
    stop = res.stop_reason ?? 'unknown'
    model = res.model
    for (const b of res.content) {
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const r of b.content) if (r.type === 'web_search_result' && !seen.has(r.url)) seen.set(r.url, { url: r.url, title: r.title ?? null, page_age: r.page_age ?? null, text: null })
      if (b.type === 'web_fetch_tool_result' && b.content.type === 'web_fetch_result') {
        const src = b.content.content?.source
        const earlier = seen.get(b.content.url)
        seen.set(b.content.url, withEarlierCopy(fetchedPage(b.content.url, b.content.content?.title ?? earlier?.title ?? null, earlier?.page_age ?? null, src && src.type === 'text' ? src.data.slice(0, 400_000) : null), earlier))
      }
    }
    const answer = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('')
    if (finalAnswer) {
      if ((res.usage.server_tool_use?.web_search_requests ?? 0) !== 0) throw new Error('The final discovery answer reported a search outside its allowance')
      const hasEarlierLeads = parseLeads(text, max).leads.length > 0
      if (stop !== 'refusal' && (!hasEarlierLeads || parseLeads(answer, max).leads.length > 0)) text = answer
      if (stop !== 'refusal' || hasEarlierLeads) stop = 'search_cap'
      break
    }
    text = answer
    // The server-side tool loop paused: send the turn back unchanged and it resumes where it stopped.
    if (stop !== 'pause_turn') break
    messages.push({ role: 'assistant', content: res.content as Anthropic.Beta.BetaContentBlockParam[] })
  }
  const parsed = stop === 'refusal' ? { leads: [], note: 'the model declined this request' } : parseLeads(text, max)
  return { ...parsed, usage: { ...usage, usd: usd(usage) }, stop, model, seen: [...seen.values()] }
}
