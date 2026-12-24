// Second pass of the discovery loop: for a lead that came back without a person or a website, one small Claude call looks for
// just that. The first pass spends its searches finding companies with the signal; this pass spends a few on each company's
// own people. It runs on the small model, in parallel, and only fills fields that are empty. It never changes the signal,
// its date or its proof, and never replaces a person the first pass already found.
import { HIRING_CONTACT_RULE } from './hiring-role-plan.ts'
import Anthropic from '@anthropic-ai/sdk'
import { classifyProviderFailure } from '../llm/provider-refusal.ts'
import { isGenericInbox, nameBound, nameSpellings, tiedToName } from '../outreach/generic-inbox.ts'
import { isPersonName } from '../people/job-title-name.ts'
import { configuredSearchAllowance, createSearchBudget, type SearchBudget } from './search-budget.ts'
import { fetchedPage, publishedEmail, type DiscoveredLead, type DiscoverUsage, type SeenPage } from './agent.ts'
import { pageReadings, withEarlierCopy } from './page-copies.ts'
import { externalHeading, ownStaffHeading } from '../section-evidence.ts'
import { retryingProviderFetch, type ProviderRetryOptions } from '../llm/provider-retry.ts'
import { isPeoplePageExact } from '../search/people-pages.ts'
import { NEW_LEADER_CONTACT_RULE } from './new-leader-plan.ts'

export const ENRICH_MODEL = process.env.DAZL_DISCOVER_ENRICH_MODEL?.trim() || 'claude-haiku-5-5'
// US$ per million tokens for the default small model, and per web search.
const PRICE = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, search: 0.01 }
const MAX_SEARCHES = configuredSearchAllowance(process.env.DAZL_DISCOVER_ENRICH_SEARCHES ?? '4')
const MAX_FETCHES = Number(process.env.DAZL_DISCOVER_ENRICH_FETCHES || 2)

// #1589, #1590: the hiring contact line is given only when the request asked for hiring, and the new-person-in-role contact line only
// when it asked for a completed hire or appointment; with neither, this is the text every lookup had before.
const systemFor = (hiring: boolean, newLeader: boolean): string => `You are given one company and what a seller wants to sell to it. Find these on the open web:
1. the company's own website domain;
2. the person at that company the seller should contact: the owner, founder or the leader of the team that would buy this. Whatever the kind of business, prefer the role its own pages show running it or buying for it. Read the business's team or about page first. A public registry can establish the person's name and current role at this exact business. Give a name and title only when a page prints them, with that page's URL. If the request says "Person already found", keep that person and do not look for another.
${hiring ? HIRING_CONTACT_RULE + '\n' : ''}
3. that person's own LinkedIn profile. Search for the person's full name with the company name and the word LinkedIn. Give the profile address (it contains /in/) only when a search result or a page shows it with this same name and this company. A company page (/company/) is not a profile. Never build or guess a profile address.
4. that person's own work email address, only if a page you opened on the business's own website prints that exact address next to their name. The address must use that same business domain. Prioritize reading that page before looking for LinkedIn. A shared inbox (info@, sales@, hello@, contact@, reception@ and the like) is not a contact: leave email null rather than give one. Never build an address from a name.

The company's own website (team, about, leadership, contact pages), a press release or a news item that names the person are good sources. Make sure the person works at THIS company: the same name at another company is a wrong answer. If you cannot find a person, say so with nulls. Never guess a name, a title or a URL.
${newLeader ? NEW_LEADER_CONTACT_RULE + '\n' : ''}
Reply with ONLY a JSON object inside <json></json> tags:
<json>{"domain":null,"person":null,"title":null,"person_source_url":null,"linkedin_url":null,"email":null,"email_source_url":null}</json>`

export interface Enriched { domain: string | null; person: string | null; title: string | null; person_source_url: string | null; linkedin_url: string | null; email: string | null; email_source_url: string | null }
const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const httpUrl = (v: unknown): string | null => { const s = str(v, 500); try { const u = new URL(s); return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null } catch { return null } }
const host = (v: unknown): string | null => {
  const s = str(v, 253).toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/^www\./, '')
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/.test(s) ? s : null
}
// A person's own profile: a LinkedIn host and a path /in/<name>, optionally followed by the language of the copy a search engine
// indexed (/in/<name>/fr). A company page, a post or a search page is not one. The same profile in two languages is one profile.
const PROFILE_PATH = /^\/in\/([^/]{2,})(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/?$/i
const isProfileUrl = (url: string): boolean => { try { const u = new URL(url); return /(^|\.)linkedin\.com$/.test(u.hostname) && PROFILE_PATH.test(u.pathname) } catch { return false } }
const profileKey = (url: string): string | null => { try { const u = new URL(url); const m = /(^|\.)linkedin\.com$/.test(u.hostname) ? PROFILE_PATH.exec(u.pathname) : null; return m ? '/in/' + decodeURIComponent(m[1]).toLowerCase() : null } catch { return null } }
// The same person: the same first and last name, ignoring case, accents, spacing, a title (Dr.) and middle names or initials.
const nameParts = (n: string | null): string[] => (n ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\b(?:dr|mr|mrs|ms|prof)\.?\s/g, ' ').match(/[a-z]{2,}/g) ?? []
// A mailbox named for a role or a desk is not a person's address, in any trade (docs/SPEC.md: no industry special cases). Function
// desks, the clientele a business serves (customers@, clients@, members@ ...) and any word of the person's own title (the role inbox a
// title like "Head Chef" or "Practice Manager" suggests) are read alike; isGenericInbox covers the shared desks.
const DESK_MAILBOX = /^(?:support|billing|accounts|careers|jobs|hr|noreply|donotreply|webmaster|helpdesk|service|manager|owner|customers?|clients?|patients?|guests?|members?|students?|parents?|tenants?|residents?|visitors?)$/
export function roleMailbox(mailbox: string, title: string | null | undefined): boolean {
  const m = mailbox.toLowerCase().replace(/[^a-z]/g, '')
  if (!m) return false
  if (DESK_MAILBOX.test(m)) return true
  const words = (title ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').match(/[a-z]{3,}/g) ?? []
  return words.some(w => m === w || m === `${w}s`)
}
export const HONORIFIC_MAILBOX = /^(?:dr|prof)[._-]?/
export const samePerson = (a: string | null, b: string | null): boolean => { const x = nameParts(a), y = nameParts(b); return x.length >= 2 && y.length >= 2 && x[0] === y[0] && x[x.length - 1] === y[y.length - 1] }
// #1037: a profile address is kept only when the run saw it (a search result or a page it opened). One it never saw may be made up.
// `seen` is what THIS lead's lookup saw, never the whole batch's: a same-named person at another company must not lend their profile.
// The result's own title must also carry the person's first and last name (review of #1596).
export function keepSeenProfile(e: Enriched, seen: ReadonlyMap<string, SeenPage>): Enriched {
  if (!e.linkedin_url) return e
  const want = profileKey(e.linkedin_url), who = nameParts(e.person)
  for (const [url, page] of seen) {
    if (!want || profileKey(url) !== want) continue
    const title = nameParts(page.title)
    // Staging, 2026-11-24: the model chose the right profile for "Rob Hale" and it was refused because its title reads "Robert Hale".
    // Besides the exact first name anywhere in the title (the rule as it was), the profile owner's own first name, the first word of
    // the title before its first separator, may be the short or the long form (one starts the other, three letters or more), with the
    // same last name. Only that first word: a headline word such as "and" also starts "Andrew" (review of PR #1693).
    const owner = nameParts((page.title ?? '').split(/\s[-–—|]\s|\|/)[0]), last = who[who.length - 1]
    const exact = title.includes(who[0]) && title.includes(last)
    const shortOrLong = owner.length >= 2 && owner[owner.length - 1] === last && Math.min(owner[0].length, who[0].length) >= 3 && (owner[0].startsWith(who[0]) || who[0].startsWith(owner[0]))
    if (who.length >= 2 && (exact || shortOrLong)) return e
  }
  return { ...e, linkedin_url: null }
}
// Staging, 2026-11-24 (16 leads looked up on five prompts): every lookup saw LinkedIn profile results, yet 4 came back with no profile
// and 2 with one the rule above refused. When the lookup ends with a named person and no profile, dazl reads the results itself. A
// LinkedIn result title reads "Name - headline | LinkedIn"; a result is this person's profile only when all of these hold (review of
// PR #1692: each closes a way to attach someone else's profile):
//   - the title STARTS with the person's first and last name (a headline that merely mentions them, "Assistant to Dana Ruiz", is someone else);
//   - after the name, the company's name as written stands as a phrase, its words adjacent and in order, and ends there (or with Inc, LLC ...) or at a separator
//     (so "Smith Roofing" is not found in "John Smith - Roofing Contractor", nor "Quanta" in "Quanta Services", nor "Sim" in "Sim Racing");
//   - nothing just before it says the job is over ("ex", "former", "previously");
//   - it is the only such profile among the results (two are left for a person to settle).
// A company whose name has no word of its own ("The Group", "Services Inc") is never matched. Bracketed text in a company name
// ("Brightsprint (YC P26)") is not part of the name.
const COMPANY_FILLER = ['the', 'and', 'inc', 'llc', 'ltd', 'limited', 'corp', 'corporation', 'company', 'group', 'holdings', 'gmbh', 'plc', 'pty', 'llp', 'services', 'solutions', 'international', 'global', 'partners', 'associates', 'consulting', 'technologies', 'systems', 'enterprises']
const fold = (s: string | null | undefined): string => (s ?? '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
export const companyWords = (company: string | null | undefined): string[] => (fold(company).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').match(/[a-z0-9]{3,}/g) ?? []).filter(w => !COMPANY_FILLER.includes(w)).slice(0, 2)
const OVER = /\b(?:ex|former|formerly|previously|past)\b/
const LEGAL_FORM = ['inc', 'llc', 'ltd', 'limited', 'corp', 'corporation', 'gmbh', 'plc', 'pty', 'llp', 'co', 'company']
/** Join only an explicit indexed employer field to a role-only profile headline.
 * This remains search metadata, never a fetched biography, email or date proof. */
function observedProfileHeadline(page:SeenPage|undefined,company:string):string{
 let title=(page?.search_title??page?.title??'').replace(/\s*[|\-–—]\s*linkedin\s*$/i,'')
 const snippet=page?.search_snippet??''
 // A search engine cuts a long title short ("... at Halton District ...") and prints the same headline in full at the start of the
 // snippet. The full headline is taken from there only when it continues the visible part of the title word for word.
 const shown=title.replace(/\s*(?:\.{3}|…)\s*$/,'')
 if(shown!==title){
  const visible=shown.match(/^.*?\s[-–—|]\s([\s\S]*)$/)?.[1]?.trim(),full=(snippet.split(/\s*[·•\n]\s*/)[0]??'').trim()
  if(visible&&visible.length>=8&&full.length>visible.length&&fold(full).startsWith(fold(visible)))title=shown.slice(0,shown.length-visible.length)+full
 }
 const rest=title.match(/^.*?\s[-–—|]\s([\s\S]*)$/)?.[1]
 if(!rest||/\b(?:at|with)\s|@|\s[-–—|]\s/i.test(rest)||/\b(?:ex|former|formerly|previously|past|retired|emeritus|assistant to)\b/i.test(snippet))return title
 const employer=snippet.match(/(?:^|[·•\n])\s*Experience:\s*([^·•\n]+)/i)?.[1]?.trim()
 const canonical=(s:string)=>{const w=fold(s).match(/[a-z0-9]+/g)??[];while(w.length&&LEGAL_FORM.includes(w.at(-1)!))w.pop();if(w[0]==='the')w.shift();return w.join(' ')}
 return employer&&canonical(employer)===canonical(company)?title+' - '+employer:title
}
// Letters after a name that are not part of it: dotted abbreviations (b.ed., ph.d, p.eng.) and common designations, at the end only.
const CREDENTIALS = /(?:\s+(?:(?:[a-z]{1,4}\.){1,3}[a-z]{0,4}\.?|mba|cpa|cfa|phd|pmp|rece|cga|cma|ca|msc|bsc|ba|ma|md|jd|llb|llm|peng|cfp|crp|sres|abr|csc)(?=\s|$))+\s*$/
export function pickSeenProfile(person: string | null, company: string | null, seen: ReadonlyMap<string, SeenPage>): string | null {
  const who = nameParts(person), firm = companyWords(company)
  if (who.length < 2 || !firm.length) return null
  // the company's name as written (without bracketed text, a leading "the" or a trailing legal form), its words adjacent and in order;
  // after it only a legal form (Inc, LLC ...) may stand before the title ends or a separator follows: "Quanta" is not "Quanta Services"
  const name = fold(company).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').match(/[a-z0-9]+/g) ?? []
  while (name.length && LEGAL_FORM.includes(name[name.length - 1])) name.pop()
  if (name[0] === 'the') name.shift()
  if (!name.length) return null
  // a one-word name must be introduced as the company ("at Sim", "@ Sim", or opening a part of the headline), not sit inside a phrase ("Racing Sim")
  const lead = name.length === 1 ? '(?:(?:^|[^a-z0-9])at\\s+|@\\s*|[-–—|,;·•]\\s*)' : '(?:^|[^a-z0-9])'
  const phrase = new RegExp(`${lead}(${name.join('[^a-z0-9]+')})(?:[^a-z0-9]+(?:${LEGAL_FORM.join('|')}))*[^a-z0-9]*(?=$|[|,;·•(/]|\\s[-–—]\\s)`)
  const found = new Map<string, string>()
  for (const [url, page] of seen) {
    const key = profileKey(url)
    if (!key) continue
    const title = fold(observedProfileHeadline(page,company!))
    const cut = title.search(/\s[-–—|]\s|\|/)
    if (cut < 0) continue
    // Letters after the name (", CITP", ", MBA, PMP") are credentials, not part of it: the name is what stands before the first comma.
    // The same letters are often written without the comma ("Lucy Jeffrey B.Ed.", "Sam Okafor MBA"): a dotted abbreviation or a
    // known designation at the end of the name is dropped the same way.
    // Never when that would leave a single word: "Amadou Ba" is a name.
    const written = title.slice(0, cut).split(',')[0], bare = nameParts(written.replace(CREDENTIALS, ' '))
    const owner = bare.length >= 2 ? bare : nameParts(written)
    if (owner.length < 2 || owner[0] !== who[0] || owner[owner.length - 1] !== who[who.length - 1]) continue
    const rest = title.slice(cut), m = phrase.exec(rest)
    // a job that is over is not this company's person, whether it says so before the name ("ex Northwind") or after ("Northwind (former)")
    if (!m || OVER.test(rest.slice(Math.max(0, m.index - 40), m.index + 1)) || OVER.test(rest.slice(m.index + m[0].length, m.index + m[0].length + 20))) continue
    found.set(key, url)
  }
  return found.size === 1 ? [...found.values()][0] : null
}
// The first pass's own profile address is held to the same rule (review of #1596): no named person, or an address the run did not see
// for that person, and it is dropped so the people pass looks for the real one.
export function dropUnseenProfile<T extends DiscoveredLead>(l: T, seen: readonly SeenPage[]): T {
  if (!l.linkedin_url) return l
  const kept = l.person ? keepSeenProfile({ domain: null, person: l.person, title: null, person_source_url: null, linkedin_url: l.linkedin_url, email: null, email_source_url: null }, new Map(seen.map(p => [p.url, p]))).linkedin_url : null
  return kept ? l : { ...l, linkedin_url: null }
}
export function parseEnriched(text: string): Enriched {
  const none = { domain: null, person: null, title: null, person_source_url: null, linkedin_url: null, email: null, email_source_url: null }
  const m = /<json>([\s\S]*?)<\/json>/.exec(text)
  let o: Record<string, unknown>
  try { const raw = JSON.parse(m ? m[1] : text) as unknown; o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {} } catch { return none }
  const person = str(o.person, 120) || null, source = person ? httpUrl(o.person_source_url) : null
  const linkedin = httpUrl(o.linkedin_url)
  // a person with no page that names them is not kept: the name could not be shown with its source
  const mail = publishedEmail(o.email, o.email_source_url)
  if (person && !source) return { ...none, ...mail, domain: host(o.domain) }
  return { ...mail, domain: host(o.domain), person, title: person ? str(o.title, 150) || null : null, person_source_url: source,
    linkedin_url: person && linkedin && isProfileUrl(linkedin) ? linkedin : null }
}

// #1037: a named person with no LinkedIn profile still needs the pass
export const needsEnrichment = (l: DiscoveredLead): boolean => !l.person || !l.domain || !l.email || !l.linkedin_url
export function mergeEnriched(l: DiscoveredLead, e: Enriched): DiscoveredLead {
  // the first pass's person is never replaced; a profile found for that SAME person fills an empty one (#1037)
  const person = l.person ? (!l.linkedin_url && e.linkedin_url && samePerson(l.person, e.person) ? { linkedin_url: e.linkedin_url } : {})
    : { person: e.person, title: e.title, person_source_url: e.person_source_url, linkedin_url: e.linkedin_url }   // never a profile that came with no person
  return { ...l, domain: l.domain ?? e.domain, ...person, ...(l.email ? {} : { email: e.email, email_source_url: e.email_source_url }) }
}

const usdOf = (u: Omit<DiscoverUsage, 'usd'>) => Math.round(((u.input_tokens * PRICE.input + u.output_tokens * PRICE.output + u.cache_read_tokens * PRICE.cacheRead + u.cache_write_tokens * PRICE.cacheWrite) / 1e6 + u.searches * PRICE.search) * 10000) / 10000

export const enrichRequest = (lead: DiscoveredLead, offer: string | null): string => [`Company: ${lead.company}`, lead.domain ? `Website: ${lead.domain}` : '', `What we know: ${lead.signal}`, `Where we read it: ${lead.evidence_url}`,
  lead.person ? `Person already found: ${[lead.person, lead.title].filter(Boolean).join(', ')}` : '', offer ? `The seller sells: ${str(offer, 400)}` : ''].filter(Boolean).join('\n')

function containsPhrase(text: string, phrase: string): boolean {
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  const target = normalize(phrase)
  return !!target && ` ${normalize(text)} `.includes(` ${target} `)
}

// The legal form at the end of a company's name, as one key per form ("Inc." and "Incorporated" are the same form).
const FORM_KEY = new Map([['incorporated', 'inc'], ['limited', 'ltd'], ['corporation', 'corp'], ['company', 'co']])
const FORM = 'incorporated|inc|pllc|llc|llp|lp|limited|ltd|corporation|corp|company|co|gmbh|plc|pty|a\\.?\\s?[şs]|s\\.a|b\\.v|s\\.r\\.l'
const formKey = (form: string): string => { const k = fold(form).replace(/[^a-z]/g, ''); return FORM_KEY.get(k) ?? k }
/** Where a text names this company without the legal form it is saved with ("Acme Tire Supply" for "Acme Tire Supply, Inc."). At
 *  least two words must remain. A name that goes on ("Acme Tire Supply Canada", "Great Acme Tire Supply") or that carries another
 *  legal form ("Acme Tire Supply Ltd") is another company. */
function namedWithoutForm(text: string, company: string): number[] {
  const forms = new Set<string>()
  let core = company.normalize('NFKC').replace(/\([^)]*\)/g, ' ').trim()
  for (let m; (m = new RegExp(`[\\s,]+(${FORM})\\.?$`, 'iu').exec(core)); core = core.slice(0, m.index)) forms.add(formKey(m[1]))
  const words = core.replace(/&/g, ' and ').match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  if (words.filter(w => w.toLowerCase() !== 'and').length < 2) return []
  const name = words.map(w => w.toLowerCase() === 'and' ? '(?:and|&)' : w).join('[^\\p{L}\\p{N}&|\\n]+')
  const page = text.normalize('NFKC'), found: number[] = []
  for (const m of page.matchAll(new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${name}(?![\\p{L}\\p{M}\\p{N}])`, 'giu'))) {
    const before = page.slice(Math.max(0, m.index - 60), m.index), after = page.slice(m.index + m[0].length, m.index + m[0].length + 60)
    const form = new RegExp(`^[\\s,]+(${FORM})(?![\\p{L}\\p{N}])`, 'iu').exec(after)
    const entity = !!form && /^\p{Lu}/u.test(form[1])   // "... Supply as buyer" is a sentence going on, not a form
    if (entity && !forms.has(formKey(form![1]))) continue
    if (!entity && /^(?:[ \t]+(?:[\p{Lu}\p{N}]|&|and\s+\p{Lu})|[-–&]\S)/u.test(after)) continue
    if (/(?:(?<![\p{L}\p{N}])(?!The\b)\p{Lu}[\p{L}\p{M}\p{N}'’.]*[ \t]+|&\s*|\S-)$/u.test(before)) continue
    found.push(m.index)
  }
  return found
}

function* aroundName(text: string, name: string, radius: number) {
  const words = name.normalize('NFKC').match(/[\p{L}\p{M}\p{N}]+/gu)
  if (!words?.length) return
  const pattern = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${words.join('[^\\p{L}\\p{M}\\p{N}]+')}(?![\\p{L}\\p{M}\\p{N}])`, 'giu')
  const normalized = text.normalize('NFKC')
  for (const match of normalized.matchAll(pattern)) {
    const start = match.index
    const end = start + match[0].length
    yield { before: normalized.slice(Math.max(0, start - radius), start), after: normalized.slice(end, end + radius) }
  }
}

// A profile card puts a biography between a person's name and their address. Within one person's block the address is theirs
// when it is the first address after the name (or the last one before it), no further than a card is long, and its local part
// spells their name. Another address in between means another person's card began; far away is another part of the page.
// So does another person's name label ("Another Person: ...") standing between the name and the address.
export const PERSON_BLOCK = 1200
// A line that starts with another person's name and a colon: their entry in a list, not this person's.
const OTHER_NAME_LABEL = /(?:^|[\n;|])\s*(?:[\p{Lu}][\p{L}'’-]+ +){1,3}[\p{Lu}][\p{L}'’-]+\s*:/u
function addressInPersonBlock(text: string, name: string, email: string): boolean {
  if (!nameBound(email.split('@')[0], name)) return false
  const addressPattern = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g
  for (const { before, after } of aroundName(text, name, PERSON_BLOCK)) {
    const next = [...after.toLowerCase().matchAll(addressPattern)][0]
    if (next?.[0] === email && !OTHER_NAME_LABEL.test(after.slice(0, next.index))) return true
    const previous = [...before.toLowerCase().matchAll(addressPattern)].at(-1)
    if (previous?.[0] === email && !OTHER_NAME_LABEL.test(before.slice(previous.index + email.length))) return true
  }
  return false
}
// Mailboxes anyone can open: an address there says nothing about where a person works.
const CONSUMER_MAIL = /^(?:gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|pm|gmx|mail|zoho|yandex|rogers|bell|sympatico|shaw|telus|cogeco|comcast|verizon|att|btinternet)\.(?:[a-z]{2,}|co\.[a-z]{2})$/
// A capitalised word or a surname particle, never a form of address ("Dr. Ruiz" says nothing about which Ruiz).
const NAME_WORD = /^(?!(?:Dr|Prof|Mr|Mrs|Ms)$)(?:\p{Lu}|(?:van|von|de|der|den|zu|da|di|del)$)/u
// Cards often print no punctuation after a name. Of the people with the buyer's surname, an address that fits them both belongs to
// the one printed nearest before it (Jörg Müller ... Jan Peter Mueller j.mueller@ is Jan's) (#2251).
function namesakeNearer(field: string, buyer: string, local: string): boolean {
  const mine = nameSpellings(buyer), text = field.normalize('NFC')
  const isFirst = (w: string) => nameSpellings(w).some(p => p.length > 0 && mine.some(m => m[0] === p[0]))
  const isLast = (w: string) => nameSpellings(w).some(p => p.length > 0 && mine.some(m => m.at(-1) === p.at(-1)))
  const words = [...text.matchAll(/[\p{L}’'-]+/gu)].map(m => ({ w: m[0], at: m.index, end: m.index + m[0].length }))
  for (let at = words.length - 1; at >= 0; at--) {
    if (!/^\p{Lu}/u.test(words[at].w) || !isLast(words[at].w)) continue
    let name = words[at].w, spoken = false
    const names: string[] = []
    for (let i = at - 1; i >= Math.max(0, at - 3) && NAME_WORD.test(words[i].w) && /^\.?\s+$/.test(text.slice(words[i].end, words[i + 1].at)); i--) {
      if (isFirst(words[i].w)) {
        if (i > 0 && isLast(words[i - 1].w) && /^,\s*$/.test(text.slice(words[i - 1].end, words[i].at))) { spoken = true; break }
        return false
      }
      names.push(name = `${words[i].w} ${name}`)
    }
    const next = words[at + 1]
    if (next && /^\p{Lu}/u.test(next.w) && /^,\s*$/.test(text.slice(words[at].end, next.at))) {
      if (isFirst(next.w)) return false
      names.push(`${next.w} ${words[at].w}`)
    }
    if (names.some(n => nameBound(local, n))) return true
    if (spoken) return false
  }
  return false
}
// Another person printed on the page who fits the address as well as the buyer does (Diego Ruiz for druiz@, Dana Klein for dana@,
// Diego (Dee) Ruiz) keeps it from the buyer when the address is theirs by position: the first address after their name, or the last
// one before it when the address after their name does not fit them. Looked at as far as a person's block reaches (#2406).
// Pages often run cards together on one line ("Dana Ruiz Owner Diego (Dee) Ruiz Designer"), so every two capitalised words side by
// side are read as a name, with a nickname in brackets or quotes or an initial allowed between them.
const NAME_GAP = /^[^\S\n]+(?:(?:[("“'‘](\p{Lu}[\p{L}’'-]*)[)"”'’]|\p{Lu}\.)[^\S\n]+)?$/u
// The names a text prints as two capitalised words in a row, with where each stands. reversed: read surname first ("Ruiz, Dana").
function printedPeople(source: string): { start: number; end: number; first: string; names: string[]; reversed?: true }[] {
  const words = [...source.matchAll(/(?<![\p{L}’'(“‘"-])\p{Lu}[\p{L}’'-]+/gu)].map(m => ({ w: m[0], at: m.index, end: m.index + m[0].length }))
  return words.slice(1).flatMap((last, i) => {
    const first = words[i], separator = source.slice(first.end, last.at)
    // A directory can print surname first. Keep the printed span for proximity
    // but use the given name for both mailbox matching and the surname guard.
    if (/^[^\S\n]*,[^\S\n]*$/.test(separator) && NAME_WORD.test(last.w)) {
      return [{ start: first.at, end: last.end, first: last.w, names: [`${last.w} ${first.w}`], reversed: true }]
    }
    const gap = separator.match(NAME_GAP)
    if (!gap || !NAME_WORD.test(first.w)) return []
    return [{ start: first.at, end: last.end, first: first.w, names: [`${first.w} ${last.w}`, ...(gap[1] ? [`${gap[1]} ${last.w}`] : [])] }]
  })
}
// The buyer's own surname printed again as a business name ("Ruiz Design") is not another person.
const ownSurnameBusiness = (first: string, buyer: string) => {
  const buyerWords = nameSpellings(buyer), own = new Set(buyerWords.flat())
  return nameSpellings(first).flat().some(w => own.has(w) && !buyerWords.some(parts => parts[0] === w))
}
const addressFits = (local: string, name: string) => nameSpellings(name).some(parts => nameBound(local, parts.join(' ')))
// Someone else the text names whose name the address fits as well: two staff called Alex, and alex@ printed on the contact page.
// Names may be printed given-name first or surname first. Words the address does not spell must not occur in lower-case prose:
// "Lakeside, Alex is" and "Meet Alex" name no one else, while "Alex Chen" stays a person beside "ask alex".
const lowerWords = (source: string) => new Set(source.replace(/[^\s@]+@[^\s@]+/g, ' ').match(/(?<![\p{L}\p{M}'’-])\p{Ll}[\p{L}\p{M}'’-]*/gu))
// A comma inside prose ("Northshire, Alex is ...") is not a surname-first directory label.
// Keep reversed labels at the end, before punctuation or another capitalised field.
const commaInProse = (source: string, p: { end: number; reversed?: true }) => !!p.reversed && /^\s+\p{Ll}/u.test(source.slice(p.end))
// Readings that share words with the buyer's own printed name ("Contact Müller, Jörg") are not someone else.
const otherPeople = (source: string, buyer: string, explicitLabel = false) => {
  const people = printedPeople(source), buyerAt = people.filter(p => p.names.some(n => samePerson(buyer, n)))
  return people.filter(p => !(!explicitLabel && commaInProse(source, p)) && !buyerAt.some(b => p.start < b.end && b.start < p.end) && !ownSurnameBusiness(p.first, buyer))
}
function anotherNameFits(text: string, buyer: string, email: string): boolean {
  const local = email.split('@')[0].replace(/\d+$/, ''), source = text.normalize('NFC'), spelled = local.replace(/[._-]/g, ''), lower = lowerWords(source)
  return otherPeople(source, buyer).some(p => p.names.some(n => addressFits(local, n) && n.split(' ').every(w => spelled.includes(fold(w)) || !lower.has(w.toLowerCase()))))
}
// Another person's entry ending in the address: their name, then only "at", a colon or a short role ("Write to Jordan Blake at
// alex@", "Jordan Blake: alex@", "Jordan Blake, Partner alex@"). The page gives the address to them, whatever name it carries. A
// name after a house number is a street ("12 Fairview Rd, Lakeside. alex@"), and prose between them gives the address to no one.
const LABEL_ONLY = /^(?:\s*(?:[:|–—-]|at)\s*|[^\S\n]*,[^\S\n]*(?:\p{Lu}[\p{L}’'-]*[^\S\n]*){1,3}[.:,|–—-]?[^\S\n]*)$/u
function anotherNameBefore(text: string, buyer: string, email: string): boolean {
  const source = text.normalize('NFC')
  // An explicit recipient label is stronger evidence than unrelated lowercase prose elsewhere on the page.
  const named = otherPeople(source, buyer, true).filter(p => !/\d[^\S\n]*$/.test(source.slice(0, p.start)))
  const literal = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return [...source.matchAll(new RegExp(`(?<![a-z0-9._%+-])${literal}`, 'gi'))].some(({ index: at }) =>
    named.some(p => p.end <= at && LABEL_ONLY.test(source.slice(p.end, at))))
}
// Where the text prints the buyer's whole name, every word in order. Two words of a longer name ("Dana Ruiz" in "Dana Ruiz Moreno")
// are not the whole name, yet they are the buyer, not someone else.
function wholeNamePlaces(source: string, buyer: string): { start: number; end: number }[] {
  const words = buyer.normalize('NFC').match(/[\p{L}\p{M}]+/gu) ?? []
  if (words.length < 2) return []
  // Spaces, a hyphen or an apostrophe between the words, or an initial's full stop; never an address's own dana.ruiz@ or dana-ruiz@,
  // nor the start of a longer double-barrelled name ("Dana Ruiz-Lee" is someone else).
  const name = new RegExp(`(?<![\\p{L}\\p{M}])${words.join('(?:[^\\S\\n]+|[-‐’\'][^\\S\\n]*|\\.[^\\S\\n]+)')}(?![\\p{L}\\p{M}@]|[-‐][\\p{L}\\p{M}])`, 'giu')
  return [...source.matchAll(name)].map(m => ({ start: m.index, end: m.index + m[0].length }))
}
export function otherPersonFits(text: string, buyer: string, email: string): boolean {
  const local = email.split('@')[0].replace(/\d+$/, ''), source = text.normalize('NFC')
  const fits = (name: string) => addressFits(local, name)
  const people = printedPeople(source)
  const buyerAt = [...people.filter(p => p.names.some(n => samePerson(buyer, n))), ...wholeNamePlaces(source, buyer)]
  // A page calls the buyer by their given name after a heading or a title ("Meet Dana", "Work With Dana"), and that reads the given
  // name as a surname. When the address spells nothing but that word, the page writes the words before it in lower case too
  // ("meet", "with") and prose runs on from the reading, they are page words, not someone's entry. Lee Dana, whose given name the
  // page never writes in lower case, and "Will Dana dana@", printed as an entry, are still someone else.
  const mailbox = local.split('+')[0].replace(/[._-]/g, ''), given = new Set(nameSpellings(buyer).map(parts => parts[0])), lower = lowerWords(source)
  const givenAsSurname = (name: string) => given.has(mailbox) && nameSpellings(name).every(parts => !nameBound(local, parts.join(' ')) || (parts.length >= 2 && parts.at(-1) === mailbox))
    && name.split(' ').slice(0, -1).every(word => lower.has(word.toLowerCase()))
  // The buyer's own name printed between a reading and the address stands nearer to it: by position the address is the buyer's.
  const buyerBetween = (from: number, to: number) => buyerAt.some(b => from <= b.start && b.end <= to)
  // Prose runs on from the reading along its own line: three lower-case words in a row ("Work With Dana and her team are"), never a
  // field after a comma, colon, dash or bracket ("Will Dana, tax partner: dana@") nor a role or contact line below a name.
  const prose = (line: string) => !/^[^\S\n]*[,:;|(–—-]/u.test(line) && /(?<![\p{L}\p{M}'’-])\p{Ll}[\p{L}\p{M}'’-]*(?:[^\S\n]+\p{Ll}[\p{L}\p{M}'’-]*){2}/u.test(line)
  // A comma reading inside a sentence ("As Head of Operations, Dana makes") follows lower-case words of that sentence; a "Lee, Dana"
  // label opens its own line or sentence.
  const midSentence = (at: number) => /(?<![\p{L}\p{M}'’-])\p{Ll}/u.test(source.slice(Math.max(0, at - PERSON_BLOCK), at).split(/[.!?]\s|\n/).at(-1)!.replace(/[^\s@]+@[^\s@]+/g, ' '))
  const addresses = [...source.toLowerCase().matchAll(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g)]
  for (const p of people) {
    if (buyerAt.some(b => p.start < b.end && b.start < p.end) || !p.names.some(fits) || ownSurnameBusiness(p.first, buyer)) continue
    // "Dana's Bookkeeping" is a possessive and a noun, not a given name and a surname.
    if ((commaInProse(source, p) && midSentence(p.start)) || /['’]s$/u.test(p.first)) continue
    const after = addresses.find(a => a.index >= p.end && a.index - p.end <= PERSON_BLOCK)
    const pageWords = p.names.filter(fits).every(givenAsSurname) && prose(source.slice(p.end, after?.index).split('\n')[0])
    if (after?.[0] === email) { if (buyerBetween(p.end, after.index) || pageWords) continue; return true }
    if (after && nameBound(after[0].split('@')[0], p.names[0])) continue
    const before = addresses.findLast(a => a.index + a[0].length <= p.start && p.start - a.index <= PERSON_BLOCK)
    if (before?.[0] === email && !buyerBetween(before.index + email.length, p.start) && !pageWords) return true
  }
  return false
}
// An initial or a first name can fit two coworkers. A model repeating the
// requested buyer's name is not proof when the directory assigns the address
// to someone else. Match a whole mailbox, then inspect the nearest printed
// directory entry. A second, unambiguous occurrence can still establish it.
function printedForBuyer(source: string, buyer: string, email: string): boolean {
  const local = email.split('@')[0].replace(/\d+$/, '')
  const literal = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const mailbox = new RegExp(`(?<![a-z0-9._%+@-])${literal}(?![a-z0-9_%+@-]|\\.[a-z0-9])`, 'gi')
  if (otherPersonFits(source, buyer, email)) return false
  for (const match of source.matchAll(mailbox)) {
    // htmlToText renders multi-recipient mail links inside brackets.
    const left = source.slice(Math.max(0, match.index - 200), match.index)
    const groupStart = left.lastIndexOf('[')
    if (groupStart > left.lastIndexOf(']')) {
      const rest = source.slice(match.index + email.length, match.index + email.length + 300)
      if (left.slice(groupStart).includes('@') || /^\s*[,;]\s*[^\s\]]+@/.test(rest)) continue
    }
    const field = left.slice(left.lastIndexOf('@') + 1)
    const names = field.matchAll(/(?:^|[\s;|.])([\p{Lu}][\p{L}’'-]+\s+[\p{Lu}][\p{L}’'-]+)\s*[,;:|–—]/gu)
    const holder = [...names].findLast(m => nameBound(local, m[1]))?.[1]
    if (holder && !samePerson(buyer, holder)) continue
    if (!namesakeNearer(field, buyer, local)) return true
  }
  return false
}

export function addressBesideName(text: string, name: string, email: string): boolean {
  // A compact directory can show multiple addresses within 200 characters. In
  // that case the address must also match this person's name, never a neighbour's.
  const addressPattern = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g
  for (const { before, after } of aroundName(text, name, 200)) {
    const addresses = new Set(`${before} ${after}`.toLowerCase().match(addressPattern))
    if (!addresses.has(email)) continue
    const local = email.split('@')[0]
    // In a staff directory (several addresses close together) an address that does not spell the name is this person's only when
    // it is the first address after their name and carries their surname or initials (MoroM@ after "Kathleen Moro Principal").
    if (addresses.size > 1 && !nameBound(local, name)) {
      const surname = (name.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').match(/[a-z]+/g) ?? []).at(-1) ?? ''
      const carries = (surname.length >= 3 && local.replace(/[^a-z]/g, '').includes(surname)) || (local.replace(/[^a-z]/g, '').length <= 4 && tiedToName(local, name))
      const next = after.toLowerCase().match(addressPattern)?.[0]
      if (!carries || next !== email || after.toLowerCase().indexOf(email) > 120) continue
    }
    for (const side of [before, after]) {
      for (const match of side.toLowerCase().matchAll(addressPattern)) {
        if (match[0] !== email) continue
        const between = side === after ? side.slice(0, match.index) : side.slice(match.index + email.length)
        if (!OTHER_NAME_LABEL.test(between)) return true
      }
    }
  }
  return false
}

// A company listed under initials ("CMB Weddings & Events") often has its spelled-out name as its website (creativemindbox.ca).
// When the established website's own label is exactly a run of two to five words some observed text prints ("Creative Mind Box"),
// that run is the company's name spelled out, and a word of the listed name that is those words' initials stands for it. Only for the
// domain the checks already accepted as the company's own; a label under eight letters says too little to be used.
function spelledOutNames(company:string,domain:string|null,seen:ReadonlyMap<string,SeenPage>):string[]{
 if(!domain)return []
 const labels=domain.toLowerCase().replace(/^www\./,'').split('.')
 const label=((labels.length>=3&&labels.at(-1)!.length===2&&labels.at(-2)!.length<=3?labels.at(-3):labels.at(-2))??'').replace(/[^a-z0-9]/g,'')
 if(label.length<8)return []
 for(const page of seen.values())for(const text of [page.search_title,page.title,page.search_snippet]){
  const tokens=fold(text).match(/[a-z0-9]+/g)??[]
  for(let i=0;i<tokens.length;i++)for(let n=2;n<=5&&i+n<=tokens.length;n++){
   const run=tokens.slice(i,i+n)
   if(run.join('')!==label)continue
   const initials=run.map(w=>w[0]).join(''),spelled=run.join(' ')
   const listed=new RegExp('(^|[^\\p{L}\\p{N}])'+initials+'(?=$|[^\\p{L}\\p{N}])','iu')
   return listed.test(company)?[spelled,company.replace(listed,(_m,before:string)=>before+spelled)]:[spelled]
  }
 }
 return []
}

// A company is often listed under one name ("Rock Star Brokerage") while its people write another on LinkedIn ("Rock Star Real
// Estate Inc."). An employer written on a LinkedIn result this lookup saw is the same company when both names are the same once
// legal forms and kind-of-business words are taken off (two words or more must remain: one word, often a place, says too little),
// or when the company's own established website prints that employer name and it starts with the same word. A job that is over
// never counts.
const BUSINESS_KIND=['brokerage','realty','real','estate','group','holdings','enterprises','associates','partners','services','solutions','agency','team']
const coreName=(s:string):string[]=>(fold(s).replace(/\([^)]*\)|\[[^\]]*\]/g,' ').match(/[a-z0-9]+/g)??[]).filter(w=>w!=='the'&&w!=='and'&&!LEGAL_FORM.includes(w)&&!BUSINESS_KIND.includes(w))
function employerAliases(company:string,domain:string|null,seen:ReadonlyMap<string,SeenPage>,established:boolean):string[]{
 const core=coreName(company),out:string[]=[]
 if(!core.length)return out
 for(const [url,page] of seen){
  if(!profileKey(url))continue
  const headline=(page.search_title??page.title??'').replace(/\s*[|\-–—]\s*linkedin\s*$/i,'')
  // A title the search engine cut short ends in the middle of a name: its last part is never taken as an employer.
  const parts=headline.replace(/\s*(?:\.{3}|…)\s*$/,'').split(/\s[-–—|]\s|\|/).slice(1).flatMap(x=>x.split(/\s+(?:at|with)\s+|\s*@\s*/i)).map(x=>x.trim())
  if(/(?:\.{3}|…)\s*$/.test(headline))parts.pop()
  for(const part of parts){
   const c=coreName(part)
   if((part.match(/[\p{L}\p{N}]+/gu)??[]).length<2||!c.length||OVER.test(fold(part)))continue
   const sameCore=core.length>=2&&c.length===core.length&&c.every((w,i)=>w===core[i])
   const printed=established&&!!domain&&c[0]===core[0]&&[...seen.values()].some(own=>host(own.url)===domain&&!!own.text&&containsPhrase(own.text,part))
   if(sameCore||printed)out.push(part)
  }
 }
 return out
}

// Directory labels can append a place to a trading name. Accept a shorter name
// only from a read homepage title, with every original label word on that homepage.
// The role a person's own LinkedIn search result states for them at this company, read from the result's title in LinkedIn's
// own forms ("Name - Role - Company", "Name - Role at Company"). Nothing is inferred: the result must be the one profile that
// names this person and this company (pickSeenProfile), the role must be the words between the name and the company, and the
// caller still passes it through the usual check. null when there is no such role, more than one profile, or a job that is over.
export function profileRole(person:string,companies:string[],seen:ReadonlyMap<string,SeenPage>):{title:string;url:string}|null{
 const found=new Map<string,{title:string;url:string}>()
 const plain=(v:string)=>{const w=fold(v).replace(/&/g,' and ').match(/[a-z0-9]+/g)??[];while(w.length&&LEGAL_FORM.includes(w.at(-1)!))w.pop();if(w[0]==='the')w.shift();return w.join(' ')}
 for(const company of companies){
  const url=pickSeenProfile(person,company,seen),key=url?profileKey(url):null,page=url?seen.get(url):undefined
  if(!url||!key||!page)continue
  const headline=observedProfileHeadline(page,company).replace(/\s*[|\-–—]\s*linkedin\s*$/i,'')
  if(/\b(?:former|formerly|previously|ex|past|retired|emeritus|assistant to)\b/i.test(`${headline} ${page.search_snippet??''}`))continue
  const rest=headline.match(/^.*?\s[-–—|]\s([\s\S]*)$/)?.[1]?.trim()??''
  const split=/^(.{2,80}?)(?:\s+(?:at|@)\s+|\s*@\s*|\s+[-–—|]\s+)(.+)$/i.exec(rest)
  if(!split||plain(split[2])!==plain(company))continue
  const title=split[1].trim().replace(/[\s,;:]+$/,'')
  if(!title||title.split(/\s+/).length>8||plain(title)===plain(company)||!/\p{L}{3}/u.test(title))continue
  found.set(key,{title,url})
 }
 return found.size===1?[...found.values()][0]:null
}
export function verifiedCompanyNames(company:string,domain:string|null,seen:ReadonlyMap<string,SeenPage>,established=true):string[]{
 // established=false: the caller is still deciding whether this domain is the company's own, so its label proves nothing yet.
 const names=[company,...(established?spelledOutNames(company,domain,seen):[]),...employerAliases(company,domain,seen,established)],words=company.match(/[\p{L}\p{N}]+/gu)??[]
 if(!domain||words.length<3)return [...new Set(names)]
 for(const page of seen.values()){
  let root=false
  try{root=new URL(page.url).pathname==='/'}catch{continue}
  if(!root||host(page.url)!==domain||!page.text||!page.title||!words.every(w=>containsPhrase(page.text!,w)))continue
  for(let n=words.length-1;n>=2;n--){
   const alias=words.slice(0,n).join(' ')
   if(containsPhrase(page.title,alias)){names.push(alias);break}
  }
 }
 return [...new Set(names)]
}

function profileRoleAtEmployer(headline:string, role:string, company:string, prose=false):boolean {
  const words=(s:string)=>fold(s).replace(/&/g,' and ').match(/[a-z0-9]+/g)??[]
  const firm=words(company), position=words(role)
  while(firm.length&&LEGAL_FORM.includes(firm.at(-1)!))firm.pop()
  if(firm[0]==='the')firm.shift()
  if(!firm.length||!position.length||/\b(?:former|formerly|previously|ex|past|retired|emeritus|assistant to)\b/i.test(headline))return false
  const r=position.join('[^a-z0-9]+'),c=firm.join('[^a-z0-9]+')
  // In a sentence of prose the role must be tied to the employer by a word ("President of X", "Manager at X"): a comma or a dash
  // between them, enough in a headline, could join two unrelated things there.
  const join=prose?'\\s+(?:of|at|with|for)\\s+(?:the\\s+)?':'(?:\\s+(?:at|with)\\s+|\\s*[-–—|,@]\\s*)'
  if(prose)return new RegExp(`\\b${r}${join}${c}\\b`,'i').test(fold(headline).replace(/&/g,' and '))
  return new RegExp(`\\b(?:${r}${join}${c}|${c}${join}${r})\\b`,'i').test(fold(headline).replace(/&/g,' and '))
}

// A page that was read on the proposed site establishes it as the company's own when it names the company: the name as given,
// or the name without a bracketed note or legal suffix (as one phrase: its words scattered over a page prove nothing). A site whose own address IS the whole name
// (mosaicevents.ca for Mosaic Events) is the company's once one of its pages has been read. One shared word never is enough.
export function siteNamesCompany(company: string, domain: string, text: string): boolean {
  if (containsPhrase(text, company)) return true
  const words = fold(company).replace(/\([^)]*\)?/g, ' ').replace(/&/g, ' and ').match(/[a-z0-9]+/g) ?? []
  while (words.length > 1 && (LEGAL_FORM.includes(words.at(-1)!) || (words.length > 2 && words.at(-1) === 'pllc'))) words.pop()
  if (!words.length) return false
  const core = words.join(' ')
  // The company's "&" is read as "and" above, so the page's is too.
  if (words.join('').length >= 4 && containsPhrase(text.replace(/&/g, ' and '), core)) return true
  // A name given with a branch or a description at its end ("Royal LePage Realty Plus Oakville, Brokerage") is named by a page
  // that prints the rest as one phrase of three or more words and prints each left-out word somewhere too.
  for (const drop of [1, 2]) {
    const head = words.slice(0, -drop), tail = words.slice(-drop)
    if (head.length >= 3 && containsPhrase(text, head.join(' ')) && tail.every(word => word.length >= 4 && containsPhrase(text, word))) return true
  }
  const labels = domain.toLowerCase().replace(/^www\./, '').split('.')
  const label = (labels.length >= 3 && labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3 ? labels.at(-3) : labels.at(-2)) ?? ''
  const compact = label.replace(/[^a-z0-9]/g, '')
  if (compact.length >= 6 && [words.join(''), words[0] === 'the' ? words.slice(1).join('') : 'the' + words.join('')].includes(compact)) return true
  // A branch of a brand on the brand's own website ("Intelligent Office Oakville" on intelligentoffice.com): the website's name is
  // the leading words of the company's name, the page prints those words as one phrase, and it prints each left-out word too.
  for (const drop of [1, 2]) {
    const head = words.slice(0, -drop), tail = words.slice(-drop)
    if (head.length >= 2 && compact.length >= 8 && head.join('') === compact && containsPhrase(text, head.join(' ')) && tail.every(word => word.length >= 4 && containsPhrase(text, word))) return true
  }
  return false
}

// Several affiliations printed for one person: "Director at Harbor Works and Advisor at West Institute". An "and" or "or" starts
// another affiliation only when a role and "at", "with" or "for" follow it; "Smith and Jones" stays one employer's name.
const CO_AFFILIATION = /\s+(?:and|or)\s+(?=(?:[\p{L}\d'’-]+\s+){1,8}?(?:at|with|for)\s)/iu
const ROLE_AT = /^(?:[\p{L}\d'’-]+\s+){1,8}?(?:at|with|for)\s+(?:the\s+)?([\s\S]+)$/iu
// A past role: "former Advisor at", "previously Director at", printed before the employer.
const past = (before: string) => /\b(?:former|formerly|previously|past|retired|emeritus)\b/i.test(before)
// The affiliations joined in front of a role: "Advisor at West Institute and " before "Director at Harbor Works", or before a
// past "former Director at Harbor Works". The capture may hold several; they are split as the ones after a role are.
const EARLIER_AFFILIATION = /(?:^|[\s,;(–—-])(?:[\p{L}\d'’-]+\s+){1,8}?(?:at|with|for)\s+(?:the\s+)?([^.;\n]+?)\s+(?:and|or)\s+(?:the\s+)?(?:(?:former|formerly|previously|past|retired|emeritus)\s+)?$/iu
// The employer of a past role, however the sentence joins it: "previously at X", "Professor Emeritus at X". "the past five years" is
// no past role. The name is read in a lookahead, so a second past role inside the same stretch is found too.
const PAST_EMPLOYER = /(?<!\bthe\s)\b(?:former|formerly|previously|past|retired|emeritus)\b[\p{L}\d'’\s-]{0,60}?\b(?:at|with|for)\s+(?:the\s+)?(?=([^.;,\n|]{2,80}))/giu
// Each "Role at Employer" printed in one run of affiliations, with its role: "Advisor at West Institute and Director at Harbor Works".
const affiliationsFrom = (role: string, employers: string) => {
  const [first, ...more] = employers.split(CO_AFFILIATION)
  return [{ role, employer: first }, ...more.flatMap(part => { const at = ROLE_AT.exec(part); return at ? [{ role: part.slice(0, part.length - at[1].length), employer: at[1] }] : [] })]
    .map(({ role, employer }) => ({ role, employer: employer.split('|')[0].trim() }))
}

// One reading of a page ties this address to another organisation. ownSite: the page is on the buyer's own website.
function readingConflict(company: string, buyer: string, title: string | null, address: string, page: SeenPage, ownSite: boolean): boolean {
  const text = page.text ?? ''
  const bound = (value: string) => addressBesideName(value, buyer, address) && printedForBuyer(value, buyer, address)
  // An outside heading lists another organisation's people, unless the buyer's own site calls it its staff.
  const outside = (label: string) => externalHeading(label) && !(ownSite && ownStaffHeading(label))
  // Nested headings: on the buyer's own site the nearest heading above the contact decides, so its own staff listed inside a
  // speakers section stay its own. On any other site an outside heading anywhere above the contact decides.
  const sections = (page.heading_sections ?? []).filter(section => bound(section.text))
  if (sections.some(section => ownSite ? outside(section.headings.at(-1)!) : section.headings.some(externalHeading))) return true
  if (page.title && outside(page.title) && bound(text) && !(ownSite && sections.length)) return true
  const lines = (page.lined ?? text).split(/\r?\n/).map(line => line.replace(/^#{1,6}\s*/, '').trim()).filter(Boolean)
  if (lines.some((line, i) => outside(line) && !!lines[i + 1] && bound(lines[i + 1]))) return true
  const entity = (name: string) => {
    const form = new RegExp(`[\\s,]+(${FORM})\\.?$`, 'iu').exec(name.trim())
    const core = form ? name.trim().slice(0, form.index) : name.trim()
    return { core: fold(core.replace(/&/g, ' and ')).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, ''), form: form ? formKey(form[1]) : null }
  }
  const different = (employer: string) => {
    const a = entity(company), b = entity(employer)
    return a.core !== b.core || (!!a.form && !!b.form && a.form !== b.form)
  }
  const pageHost = (host(page.url) ?? '').replace(/[^a-z0-9]/g, '')
  const personKey = fold(buyer).replace(/[^a-z0-9]/g, '')
  const ownPage = (!!page.title && fold(page.title).trim() === fold(company).trim()) || siteNamesCompany(company, host(page.url) ?? '', '') || (containsPhrase(company, buyer) && !!personKey && pageHost.includes(personKey) && containsPhrase(text, company))
  // Only a relationship the buyer's own page states relates an outside employer. Without one, a named agent's
  // brokerage mailbox is omitted: a missing address is safer than a wrong recipient.
  const related = (name: string) => {
    if (!bound(text) || !ownPage) return false
    const parentInEntry = [...aroundName(text, buyer, 300)].some(({ after }) => {
      const end = after.toLowerCase().indexOf(address)
      return end >= 0 && containsPhrase(after.slice(0, end).split(/(?<=[.!?])\s+/u)[0], `parent company ${name}`)
    })
    return parentInEntry || containsPhrase(text, `${company} is affiliated with ${name}`) || containsPhrase(text, `${company} is a subsidiary of ${name}`) || containsPhrase(text, `${name} is the parent company of ${company}`)
  }
  if (page.structured_contacts?.some(record => samePerson(buyer, record.name) && record.email?.toLowerCase() === address && !!record.employer && different(record.employer) && !related(record.employer))) return true
  if (!bound(text)) return false
  const role = title?.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = role ? new RegExp(`\\b${role}\\s+(?:at|with|for)\\s+(?:the\\s+)?([^.;\\n]{2,120})`, 'gi') : null
  // A leading past role ("former Director at ...") matches too: its own affiliation is left out below and the ones after it are read.
  const stated = /^\s*(?:(?:is\s+(?:an?\s+)?)?(?:[\p{L}\d'’-]+\s+){1,8}?(?:at|with|for)|works\s+(?:at|for)|is\s+employed\s+by)\s+(?:the\s+)?([^.;\n]{2,120})/iu
  return [...aroundName(text, buyer, 300)].some(({ after }) => {
    const next = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.exec(after)
    if (!next || next[0].toLowerCase() !== address) return false
    const sentence = after.slice(0, next.index).split(/(?<=[.!?])\s+/u)[0]
    // "former" before an earlier "and", "or", comma or semicolon belongs to that earlier role: "former Advisor at Harbor Works and
    // Director at ..." is a current directorship.
    const isPast = (found: RegExpExecArray) => past(sentence.slice(0, found.index).split(/\s(?:and|or)\s|[,;]/i).at(-1)! + found[0].slice(0, -found[1].length))
    // Every printing of the proposed role, each starting at a later word than the one before: an earlier one may be past.
    const proposed: RegExpExecArray[] = []
    if (pattern) for (let found: RegExpExecArray | null; (found = pattern.exec(sentence)); pattern.lastIndex = found.index + 1) proposed.push(found)
    // A proposed role printed only as past is no affiliation: the person's current ones are read as when no role is proposed,
    // from the sentence's first role, or from the past one when the sentence does not open with a role.
    const direct = proposed.find(found => !isPast(found)) ?? null, match = direct ?? stated.exec(sentence) ?? proposed[0]
    const buyerName = entity(company)
    const label = address.split('@')[1]?.split('.')[0] ?? ''
    const mailboxSpells = (employer: string) => { const distinctive = companyWords(employer)[0]; return !!distinctive && distinctive.length >= 4 && label.startsWith(distinctive) }
    const ownTradeName = (employer: string) => { const name = entity(employer); return containsPhrase(text, `${company} trading as ${employer}`) || (!name.form && buyerName.core.startsWith(`${name.core} `)) }
    // A mailbox on a past employer's name is that employer's address, unless it is on the buyer's name too.
    const buyerWord = companyWords(company)[0]
    if (!(buyerWord && label.startsWith(buyerWord)) && [...sentence.matchAll(PAST_EMPLOYER)].some(([, found]) => {
      const employer = found.trim(), first = [...employer][0]
      return !!first && first !== first.toLowerCase() && mailboxSpells(employer) && different(employer) && !related(employer) && !ownTradeName(employer)
    })) return true
    if (!match) return false
    // Every affiliation printed for the person, each with its role, the ones before the matched role included. A past one is
    // left out here: a past employer refuses only a mailbox on its own name, above.
    const earlier = EARLIER_AFFILIATION.exec(sentence.slice(0, match.index))
    const [own, ...later] = affiliationsFrom(match[0].slice(0, -match[1].length), match[1])
    const current = ({ role }: { role: string }) => !past(role)
    const affiliations = [
      ...(earlier ? affiliationsFrom(earlier[0].slice(0, earlier[0].lastIndexOf(earlier[1])), earlier[1]).filter(current) : []),
      ...(isPast(match) ? [] : [own]),
      ...later.filter(current),
    ]
    const conflict = ({ role, employer }: { role: string; employer: string }) => {
      const first = [...employer][0], name = entity(employer)
      const roleScope = !name.form && (/\bfor\s+(?:the\s+)?$/i.test(role) && !/^\s*(?:works|is employed)\b/i.test(role) || /\b(?:office|branch|department|region)\s*$/i.test(name.core))
      const employerEvidence = !!name.form || (name.core !== buyerName.core && containsPhrase(employer, company)) || mailboxSpells(employer)
      return !ownTradeName(employer) && !related(employer) && !roleScope && employerEvidence && employer.split(/\b(?:and|or)\b/i).length === 1 && !!first && first === first.toUpperCase() && first !== first.toLowerCase() && different(employer)
    }
    // The proposed role's own employer decides as for one employer, wherever it is listed. Beyond it, every stated employer is
    // shown to be another organisation, or one is and the mailbox is on its name: an employer without that evidence may be the
    // buyer under another name, so it alone never refuses the address.
    if (direct && conflict(own)) return true
    const others = affiliations.filter(conflict)
    return !!others.length && (others.length === affiliations.length || others.some(({ employer }) => mailboxSpells(employer)))
  })
}

/** The page, or any other reading of it (lib/discover/page-copies.ts), ties the address to another employer than the buyer.
 *  domain: the buyer's own website, when it is known. */
export function directEmployerConflict(company: string, buyer: string, title: string | null, email: string, page: SeenPage, domain: string | null = null): boolean {
  return pageReadings(page).some(reading => readingConflict(company, buyer, title, email.toLowerCase(), reading, !!domain && host(reading.url) === domain))
}

export function verifyContact(lead: DiscoveredLead, candidate: Enriched, seen: ReadonlyMap<string, SeenPage>): Enriched {
  const personPage = candidate.person_source_url ? seen.get(candidate.person_source_url)?.text : null
  const proposedDomain = candidate.domain
  const domain = lead.domain ?? (proposedDomain && [...seen.values()].some(page =>
    host(page.url) === proposedDomain && page.text && (siteNamesCompany(lead.company, proposedDomain, page.text) || verifiedCompanyNames(lead.company,proposedDomain,seen,false).length>1)) ? proposedDomain : null)
  // The model may name the organisation's parent website (hcdsb.org) when the pages read are on a part of it (secondary.hcdsb.org):
  // the part that was read and names the company is the established website.
  const part = domain || !proposedDomain ? null : [...seen.values()].map(page => ({ h: host(page.url), page })).find(({ h, page }) => !!h && h.endsWith('.' + proposedDomain) && !!page.text && siteNamesCompany(lead.company, h, page.text))?.h ?? null
  if (part) return verifyContact(lead, { ...candidate, domain: part }, seen)
  candidate = { ...candidate, domain }
  const establishedDomain = domain && [...seen.values()].some(page => host(page.url) === domain && page.text && siteNamesCompany(lead.company, domain, '')) ? domain : null
  // Keep an established buyer's identity across enrichment. Initial + surname
  // can match two people, even when the company really publishes the address.
  if (lead.person && candidate.person && !samePerson(lead.person, candidate.person)) {
    candidate = { ...candidate, email: null, email_source_url: null }
  }
  // Owner ruling (#2251): a page of the address's own site that prints it for two or more named people and in its footer makes it the
  // company's shared mailbox (lib/scan/fetch-page.ts sharedStaffMailboxes), so it is no one person's email, whichever page is cited.
  // The person stays; the website read keeps the address as the company's contact.
  const mailbox = candidate.email?.trim().toLowerCase()
  const mailboxSite = mailbox?.split('@')[1]
  if (mailbox && mailboxSite && [...seen.values()].some(page => page.shared_mailboxes?.includes(mailbox) &&
    (host(page.url) === mailboxSite || !!host(page.url)?.endsWith('.' + mailboxSite)))) {
    candidate = { ...candidate, email: null, email_source_url: null }
  }
  const ownPage = (url: string | null) => !!domain && !!url && host(url) === domain
  const person = candidate.person
  const title = candidate.title
  const entries = !personPage ? [] : ownPage(candidate.person_source_url)
    ? [personPage] : personPage.split(/\r?\n[ \t]*\r?\n/)
  const schemaPeople=(url:string|null)=>url?seen.get(url)?.structured_contacts??[]:[]
  const schemaEmployer=(employer:string|null,url:string|null)=>employer
    ? verifiedCompanyNames(lead.company,domain,seen).some(name=>fold(name).replace(/[^a-z0-9]/g,'')===fold(employer).replace(/[^a-z0-9]/g,''))
    : ownPage(url)&&isPeoplePageExact(url??'')
  const schemaPerson=person&&isPersonName(person)&&title&&schemaPeople(candidate.person_source_url).some(record=>samePerson(person,record.name)&&record.role&&containsPhrase(record.role.replace(/&/g,' and '),title.replace(/&/g,' and '))&&!/\b(?:former|retired|emeritus|assistant to)\b/i.test(record.role)&&schemaEmployer(record.employer,candidate.person_source_url))
  // A page on someone else's website whose own title opens with the company's name (its profile in a directory, an association's
  // member page, a news item about it) is a page about this company: the people it names with a title are the company's, without
  // the company's name having to stand beside each of them again. A host that carries many organisations' own posts is never such a page.
  const personTitle = candidate.person_source_url ? seen.get(candidate.person_source_url)?.title ?? '' : ''
  const opens = (text: string, name: string) => { const n = (v: string) => v.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the /, ''); return !!n(name) && (n(text) + ' ').startsWith(n(name) + ' ') }
  const aboutCompany = !!personTitle && !/(?:^|\.)(?:linkedin|facebook|instagram|twitter|x|youtube|tiktok|reddit)\.com$/i.test(host(candidate.person_source_url ?? '') ?? '') && (verifiedCompanyNames(lead.company, domain, seen).some(name => name.trim().split(/\s+/).length >= 2 && opens(personTitle, name))
    || namedWithoutForm(personTitle.trim().replace(/^the /i, ''), lead.company)[0] === 0)
  // A page of the company's own website that is about this one person (their own profile page: the page's title or its address
  // carries their name) may print the role anywhere on it, not only within a few words of the name: a profile opens with the
  // name and gives the role further down. The role must still be printed on that page, and a past role is still refused.
  const personUrl = candidate.person_source_url ?? ''
  const slug = (() => { try { return decodeURIComponent(new URL(personUrl).pathname).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ') } catch { return '' } })()
  const nameWords = person ? fold(person).match(/[a-z]+/g) ?? [] : []
  const ownProfile = !!person && !!title && isPersonName(person) && ownPage(personUrl) && !!personPage && nameWords.length >= 2
    && (containsPhrase(personTitle, person) || nameWords.every(w => w.length >= 2 && (' ' + fold(slug) + ' ').includes(' ' + w + ' ')))
    && containsPhrase(personPage.replace(/&/g, ' and '), title.replace(/&/g, ' and '))
    && [...aroundName(personPage, person, 60)].length > 0
    && !new RegExp(`\\b(?:former|formerly|retired|emeritus|assistant to)\\b[^.]{0,40}${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(personPage)
  const verifiedPerson = schemaPerson || ownProfile || (person && isPersonName(person) && title && entries.some(entry => {
    for (const { before, after } of aroundName(entry, person, 300)) {
      const nearby = `${before} ${person} ${after}`
      if (!containsPhrase(nearby.replace(/&/g, ' and '), title.replace(/&/g, ' and ')) || (!ownPage(candidate.person_source_url) && !containsPhrase(nearby, lead.company) && !namedWithoutForm(nearby, lead.company).length && !aboutCompany)) continue
      if (!/\b(?:former|retired|emeritus|assistant to)\b/i.test(`${before.slice(-30)} ${person} ${after.slice(0, 50)}`)) return true
    }
    return false
  }))
  // LinkedIn often blocks body fetches. A unique profile observed by this lookup
  // can still establish a manual contact when its public title matches the exact
  // person, buying role and employer. This never verifies a guessed email.
  const profiles=new Map<string,string>()
  if(!verifiedPerson && person && isPersonName(person) && title){
    for(const company of verifiedCompanyNames(lead.company,domain,seen)){
      const url=pickSeenProfile(person,company,seen),key=url?profileKey(url):null
      // The title may read only "Name - Company": the role then stands in the same result's own description, joined to this
      // employer in one sentence ("President of DCM Event Management").
      const described=(seen.get(url??'')?.search_snippet??'').split(/(?<=[.!?])\s+|\s[·•]\s/).some(sentence=>profileRoleAtEmployer(sentence,title,company,true))
      if(url&&key&&(profileRoleAtEmployer(observedProfileHeadline(seen.get(url),company),title,company)||described))profiles.set(key,url)
    }
  }
  const profile=profiles.size===1?[...profiles.values()][0]:null
  const profilePerson=!!profile
  // Owner decision 2026-12-12: a LinkedIn result that names this person and this company as the employer, with no role anywhere
  // in it, is still a contact, shown as "contact found, role not confirmed". The same guards hold: exactly one such profile, the
  // company as written (or a name verified as its own), never a job that is over, and never an assistant's line.
  const roleless=(()=>{
    if(verifiedPerson||profilePerson||!person||!isPersonName(person))return null
    const found=new Map<string,string>()
    for(const company of verifiedCompanyNames(lead.company,domain,seen)){
      const url=pickSeenProfile(person,company,seen),key=url?profileKey(url):null,page=url?seen.get(url):undefined
      if(!url||!key)continue
      // Only LinkedIn's own "Name - Company" form: after the name stands the company and nothing else. A headline that says
      // more (a role, another employer, "helping X") is judged by the role rule above, never here.
      const headline=`${page?.search_title??page?.title??''}`.replace(/\s*[|\-–—]\s*linkedin\s*$/i,'')
      const rest=headline.match(/^.*?\s[-–—|]\s([\s\S]*)$/)?.[1]??''
      const plain=(v:string)=>{const w=fold(v).replace(/&/g,' and ').match(/[a-z0-9]+/g)??[];while(w.length&&LEGAL_FORM.includes(w.at(-1)!))w.pop();if(w[0]==='the')w.shift();return w.join(' ')}
      if(!rest||plain(rest)!==plain(company))continue
      if(/\b(?:former|formerly|previously|ex|past|retired|emeritus|assistant to)\b/i.test(`${headline} ${page?.search_snippet??''}`))continue
      found.set(key,url)
    }
    return found.size===1?[...found.values()][0]:null
  })()
  // Owner decision 2026-12-11: a person's own address is one the company's own website prints and that carries their own name.
  // The address must be printed on a page that was read on the company's own domain, be on that domain, and not be a shared or
  // role inbox. Its local part must carry the surname (samina.sial@, ssial@); a first-name address (samina@) counts only when a
  // page of the company's own site prints the full name. A guessed address is on no page, so it never passes.
  // With no verified role and no LinkedIn match the person is still a contact through it, the role blank ("contact found, role not
  // confirmed"). A verified person keeps it too, whichever page of the site prints it (a contact page, a footer): their role being
  // verified never makes their own address count less (#2606).
  const ownNameEmail = (() => {
    if (!person || !isPersonName(person) || !candidate.email || !ownPage(candidate.email_source_url)) return null
    const address = candidate.email.trim().toLowerCase(), [local, addressDomain] = address.split('@')
    const source = seen.get(candidate.email_source_url!)?.text
    if (!local || !addressDomain || !source || !printedForBuyer(source, person, address)) return null
    // On a page that names a verified person, where the address stands decides (beside their name, inside their own card), as below.
    if ((verifiedPerson || profilePerson) && containsPhrase(source.replace(/[^\s@]+@[^\s@]+/g, ' '), person)) return null
    // The company's own page may print a person's address on another business domain (a franchise's, a parent's, the person's
    // own practice). It is theirs only when it stands right beside their name there; a consumer mailbox is never a work email.
    if (addressDomain !== domain && (CONSUMER_MAIL.test(addressDomain) || !addressBesideName(source, person, address))) return null
    // A model-proposed domain is not proof of the buyer's own site: only an established one outweighs a page that ties the
    // address to another employer.
    if (addressDomain !== establishedDomain && (directEmployerConflict(lead.company, person, title, address, seen.get(candidate.email_source_url!)!, establishedDomain) || (candidate.person_source_url && seen.has(candidate.person_source_url) && directEmployerConflict(lead.company, person, title, address, seen.get(candidate.person_source_url)!, establishedDomain)))) return null
    const mailbox = local.split('+')[0].replace(/[._-]/g, '').replace(/\d+$/, '')
    // A desk word anywhere in the address (harbour.team@, sales.oakville@) makes it a desk, whatever "name" it was given.
    if (local.split(/[._+-]/).some(token => isGenericInbox(token + '@' + addressDomain))) return null
    if (isGenericInbox(address) || roleMailbox(mailbox, candidate.title)) return null
    // Owner decision 2026-12-12: an address that does not spell the name is still this person's when the company's own page
    // prints it right beside their name, and no other address stands there.
    if (!nameBound(local, person)) return addressBesideName(source, person, address) ? address : null
    // Printed apart from their name, the address is theirs by its name alone: never when another person the site's pages name fits
    // it too, or a page prints it just after someone else's name.
    if (!addressBesideName(source, person, address) && [...seen.values()].some(p => ownPage(p.url) && !!p.text && (anotherNameFits(p.text, person, address) || anotherNameBefore(p.text, person, address)))) return null
    const carriesSurname = nameSpellings(person).some((parts, _, [plain]) => parts.length >= 2 && plain!.at(-1)!.length >= 3 && mailbox.includes(parts.at(-1)!))
    const namePrinted = [...seen.values()].some(p => ownPage(p.url) && !!p.text && containsPhrase(p.text, person))
    return carriesSurname || namePrinted || addressDomain !== domain ? address : null
  })()
  if (ownNameEmail && !verifiedPerson && !profilePerson) return { ...candidate, title: null, person_source_url: candidate.email_source_url, linkedin_url: null, email: ownNameEmail }
  const contact = verifiedPerson ? candidate : profilePerson
    ? { ...candidate, person_source_url:profile, linkedin_url:profile }
    : roleless ? { ...candidate, title: null, person_source_url: roleless, linkedin_url: roleless }
    : { ...candidate, person: null, title: null, person_source_url: null, linkedin_url: null }
  if (ownNameEmail) return { ...contact, email: ownNameEmail }
  const buyer = lead.person ?? contact.person
  const email = contact.email?.toLowerCase()
  // Owner decision 2026-11-23: a named person's address at the company's own domain counts wherever it is printed. On a page that
  // is not the company's own it must stand right beside their name and carry it.
  const elsewhere = !!email && !!domain && !ownPage(contact.email_source_url) && email.split('@')[1] === domain
  if (buyer && isPersonName(buyer) && (!person || samePerson(buyer, contact.person)) && email && (ownPage(contact.email_source_url) || elsewhere)) {
    const [local, addressDomain] = email.split('@')
    if (elsewhere && !(nameBound(local, buyer) || tiedToName(local, buyer))) return { ...contact, email: null, email_source_url: null }
    const mailbox = local.split('+')[0].replace(/[._-]/g, '').replace(/\d+$/, '')
    const source = seen.get(contact.email_source_url!)?.text
    const structuredEmail=schemaPeople(contact.email_source_url).some(record=>samePerson(buyer,record.name)&&record.email?.toLowerCase()===email&&schemaEmployer(record.employer,contact.email_source_url))
    const outsideEmployer = addressDomain !== establishedDomain && ((!!contact.email_source_url && seen.has(contact.email_source_url) && directEmployerConflict(lead.company, buyer, title, email, seen.get(contact.email_source_url)!, establishedDomain)) || (!!candidate.person_source_url && seen.has(candidate.person_source_url) && directEmployerConflict(lead.company, buyer, title, email, seen.get(candidate.person_source_url)!, establishedDomain)))
    if ((addressDomain === domain || !CONSUMER_MAIL.test(addressDomain ?? '')) && !outsideEmployer && !isGenericInbox(mailbox) && !roleMailbox(mailbox, contact.title) &&
      ((source && printedForBuyer(source, buyer, email) && (addressBesideName(source, buyer, email) || (!elsewhere && addressDomain === domain && addressInPersonBlock(source, buyer, email)))) || structuredEmail)) return { ...contact, email }
  }
  return { ...contact, email: null, email_source_url: null }
}

async function enrichOne(client: Anthropic, lead: DiscoveredLead, offer: string | null, rules: { hiring: boolean; newLeader: boolean }, allSeen: Map<string, SeenPage>, usage: Omit<DiscoverUsage, 'usd'>, searchBudget: SearchBudget, safe: () => boolean, signal?: AbortSignal): Promise<Enriched> {
  const user = enrichRequest(lead, offer)
  const seen = new Map<string, SeenPage>()   // this lookup's own results: the profile check reads these only
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: user }]
  let text = ''
  for (let turn = 0; turn < 3; turn++) {
    const reservation = await searchBudget.reserve(MAX_SEARCHES)
    if (!safe()) throw new Error('Enrichment accounting is uncertain; no further request was sent')
    const res = await client.messages.stream({
      model: ENRICH_MODEL, max_tokens: 4000, service_tier: 'standard_only', system: systemFor(rules.hiring, rules.newLeader),
      tools: [
        ...(reservation.allowance > 0 ? [{ type: 'web_search_20250305' as const, name: 'web_search' as const, max_uses: reservation.allowance }] : []),
        { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: MAX_FETCHES, max_content_tokens: 4000 },
      ],
      messages,
    }, { signal }).finalMessage()
    if (res.model !== ENRICH_MODEL ||
      ![res.usage.input_tokens, res.usage.output_tokens, res.usage.cache_read_input_tokens, res.usage.cache_creation_input_tokens]
        .every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Enrichment usage is unavailable; reservation retained')
    }
    await reservation.settle(reservation.allowance === 0 ? 0 : res.usage.server_tool_use?.web_search_requests)
    usage.requests++
    usage.input_tokens += res.usage.input_tokens ?? 0
    usage.output_tokens += res.usage.output_tokens ?? 0
    usage.cache_read_tokens += res.usage.cache_read_input_tokens ?? 0
    usage.cache_write_tokens += res.usage.cache_creation_input_tokens ?? 0
    usage.searches += res.usage.server_tool_use?.web_search_requests ?? 0
    for (const b of res.content) {
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) for (const r of b.content) if (r.type === 'web_search_result' && !seen.has(r.url)) seen.set(r.url, { url: r.url, title: r.title ?? null, page_age: r.page_age ?? null, text: null })
      if (b.type === 'web_fetch_tool_result' && b.content.type === 'web_fetch_result') {
        const src = b.content.content?.source
        seen.set(b.content.url, withEarlierCopy(fetchedPage(b.content.url, b.content.content?.title ?? null, null, src && src.type === 'text' ? src.data.slice(0, 200_000) : null), seen.get(b.content.url)))
      }
    }
    text = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('')
    if (res.stop_reason !== 'pause_turn') break
    messages.push({ role: 'assistant', content: res.content as Anthropic.ContentBlockParam[] })
  }
  for (const [url, page] of seen) if (!allSeen.has(url) || page.text) allSeen.set(url, withEarlierCopy(page, allSeen.get(url)))
  const verified = keepSeenProfile(verifyContact(lead, parseEnriched(text), seen), seen)
  // A lone address on a team page can still belong to another person.
  const buyerName = lead.person ?? verified.person
  const buyer = nameParts(buyerName).join(' ')
  const title = lead.person ? lead.title : verified.title
  // An honorific may lead the address (dr.ruiz@, prof.ruiz@), in any trade: it is this person's when they go by it (the printed name or
  // the title says so), or when the page that prints the address names nobody else with that honorific and this surname.
  const parts = nameParts(buyerName), first = parts[0] ?? '', surname = parts[parts.length - 1] ?? ''
  const source = verified.email_source_url ? seen.get(verified.email_source_url)?.text ?? allSeen.get(verified.email_source_url)?.text ?? '' : ''
  const otherHolder = parts.length >= 2 && [...fold(source).matchAll(new RegExp(`\\b(?:dr|prof)\\.?\\s+((?:[a-z'-]+\\s+){0,2})${surname}\\b`, 'g'))].some(m => !m[1].includes(first))
  const honorific = /^(?:dr|prof)\.?\s/i.test(buyerName ?? '') || /\b(?:doctor|professor)\b/i.test(title ?? '') || (parts.length >= 2 && !otherHolder)
  const mailbox = verified.email?.split('@')[0].replace(/\d+$/, '') ?? ''
  const matchesBuyer = nameBound(mailbox, buyer) || (honorific && nameBound(mailbox.replace(HONORIFIC_MAILBOX, ''), buyer))
  const kept = verified.email && !matchesBuyer
    ? { ...verified, email: null, email_source_url: null }
    : verified
  if (kept.linkedin_url) return kept
  // no profile from the model, or one the rule refused: the results themselves may still show this person's profile at this company
  const who = kept.person ?? lead.person
  const own = pickSeenProfile(who, lead.company, seen)
  return own ? { ...kept, person: who, linkedin_url: own } : kept
}

// Fills the empty person and website fields of the leads that need it. A lead whose call fails is returned unchanged.
export async function enrichLeads(leads: DiscoveredLead[], o: { offer?: string | null; maxLeads?: number; hiring?: boolean; newLeader?: boolean }, deps: { apiKey: string; fetch?: typeof fetch; signal?: AbortSignal; searchBudget?: SearchBudget; retry?: ProviderRetryOptions }, concurrency = 4): Promise<{ leads: DiscoveredLead[]; usage: DiscoverUsage; seen: SeenPage[]; enriched: number; accountingUncertain?: boolean; providerRefused?: boolean }> {
  if (ENRICH_MODEL !== 'claude-haiku-5-5') throw new Error('Enrichment requires the supported small-model cost policy')
  let next = 0, enriched = 0, accountingUncertain = false, refused = false
  // GetFoolish/dazl-qa#36: a rate-limit 429 the provider did not process is waited out and sent again (lib/llm/provider-retry.ts). Nothing is
  // sent again once another lookup's accounting became uncertain: unknown spending stops further paid work.
  const client = new Anthropic({ apiKey: deps.apiKey, fetch: retryingProviderFetch(deps.fetch, { ...deps.retry, mayRetry: () => !accountingUncertain && (deps.retry?.mayRetry?.() ?? true) }), maxRetries: 0 })
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 0, requests: 0 }
  const seen = new Map<string, SeenPage>()
  const searchBudget = deps.searchBudget ?? createSearchBudget()
  const out = [...leads]
  const todo = leads.map((l, i) => ({ l, i })).filter(x => needsEnrichment(x.l)).slice(0, o.maxLeads ?? leads.length)   // the caller's limit; with none, every lead that needs it (docs/SPEC.md rule 3)
  await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, async () => {
    for (let k = next++; k < todo.length; k = next++) {
      if (accountingUncertain || refused) break
      const { l, i } = todo[k]
      try {
        const merged = mergeEnriched(l, await enrichOne(client, l, o.offer ?? null, { hiring: o.hiring === true, newLeader: o.newLeader === true }, seen, usage, searchBudget, () => !accountingUncertain, deps.signal))
        if (merged.person !== l.person || merged.domain !== l.domain || merged.linkedin_url !== l.linkedin_url || merged.email !== l.email) enriched++
        out[i] = merged
      } catch (e) {
        // GetFoolish/dazl-qa#48: a lookup the provider refused before running anything (lib/llm/provider-refusal.ts) cost nothing, and
        // every answered turn before it is already in `usage`. The lead stays as it was and no further lookup is sent.
        if (classifyProviderFailure(e).ran === 'no') refused = true
        else accountingUncertain = true
      }
    }
  }))
  return { leads: out, usage: { ...usage, usd: usdOf(usage) }, seen: [...seen.values()], enriched, accountingUncertain, ...(refused ? { providerRefused: true } : {}) }
}
