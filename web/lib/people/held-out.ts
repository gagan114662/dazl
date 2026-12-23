// #2550 step 5: the quality gate. A held-out sample of the lead base (a fixed number of companies for each segment and country, drawn with
// a seed nobody tuning the base has seen, kept only on the search host) is judged by opening each company's real site:
//   right_company    its home page names the company (nameOnPage, the crawl's own identity rule)
//   working_contact  a contact the base holds for it is printed on its own site now: an email whose domain has a mail server, or a phone
//   named_person     the base holds a person's own address for it (email-quality kind 'person'), and the site prints both the address and
//                    that person's name
// Each is pass, fail or unknown, and unknown exactly when the site could not be read: no website, robots refused, or the home page did not
// load. A company the base holds no contact for fails working_contact and named_person. A rate is passes over companies whose site was read.
// Only the company's own site is opened, through the crawl's guarded reader; nothing is sent to anybody. The published table holds counts
// and rates only, never a name, an address or a link.
import { crawlSite, nameOnPage, plainText, type Get } from '../connectors/sitecrawl.ts'
import { revealEmails } from './email-reveal.ts'
import { toE164, callingCode } from '../outreach/phone.ts'
import { classifyAddress } from './email-quality.ts'
import { checkDomainMx, type MxLookup } from './email-check.ts'

export interface HeldOutContact { email?: string | null; phone?: string | null; person?: string | null; source: string; seen_at: number }
export interface HeldOutCompany { company_id: string; name: string; website: string | null; country: string; segment: string; contacts: HeldOutContact[] }
export type Verdict = 'pass' | 'fail' | 'unknown'
export interface Judged { company_id: string; segment: string; country: string; right_company: Verdict; working_contact: Verdict; named_person: Verdict; pages: number; judged_at: number; unread?: string }

/** What one visit to a company's own site saw: whether its home page was read (and the crawl's reason when not), the home page's name
 *  fields, and every own-site page read. */
export interface SiteRead { read: boolean; reason: string; homeNorm: string; heading: string; pages: string[] }
export type ReadSite = (host: string) => Promise<SiteRead>

/** The crawl's own site reader (robots, home page, contact and team pages, polite gaps), keeping the raw HTML of each own-site page. */
export function readSiteWith(get?: Get, gapMs?: number): ReadSite {
  return async host => {
    const pages: string[] = []
    const r = await crawlSite(host, get, gapMs, undefined, false, undefined, (html, _url, status) => { if (status < 400) pages.push(html) })
    return { read: typeof r.homeNorm === 'string', reason: r.reason, homeNorm: r.homeNorm ?? '', heading: r.homeHeading ?? '', pages }
  }
}

const host = (website: string | null): string | null => {
  if (!website?.trim()) return null
  try { const u = new URL(website.includes('://') ? website.trim() : `https://${website.trim()}`); return u.protocol === 'https:' || u.protocol === 'http:' ? u.hostname.toLowerCase().replace(/^www\./, '') : null } catch { return null }
}
// Addresses are taken out before a name is looked for: dana.reyes@ folds to the words "dana reyes", which is not the site naming her.
const ADDRESS = /[^\s<>"'()@]+@[^\s<>"'()]+/g
const fold = (s: string) => ` ${s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `
// A phone printed on the page: its national number (E.164 without the calling code) in the page's text or a tel: link, digit by digit
// with the separators a site prints inside a number ((555) 010-0199, 030 123 4567) allowed between digits, optionally after 00, the
// calling code or a trunk 0 (+49 (0)30 ...). It must not touch another digit, so a match inside a longer number is not this phone,
// while two numbers printed side by side (a phone beside a fax) still read as two.
const SEP = '[\\s().\\u00a0-]*'
const spaced = (digits: string) => [...digits].join(SEP)
function phonePrinted(phone: string, country: string, text: string, html: string): boolean {
  const e164 = toE164(phone, country), code = callingCode(country)
  if (!e164) return false
  const national = code && e164.slice(1).startsWith(code) ? e164.slice(1 + code.length) : e164.slice(1)
  if (national.length < 7) return false
  const tel = [...html.matchAll(/href\s*=\s*["']tel:([^"']+)["']/gi)].map(m => m[1]).join(' ')
  const prefix = `(?:00${SEP})?${code ? `(?:${spaced(code)}${SEP})?` : ''}(?:0${SEP})?`
  return new RegExp(`(?<!\\d)${prefix}${spaced(national)}(?!\\d)`).test(`${text} ${tel}`)
}

/** One company of the sample, judged on its own site. `now` in seconds. */
export async function judgeCompany(c: HeldOutCompany, readSite: ReadSite, lookup?: MxLookup, now: () => number = () => Math.floor(Date.now() / 1000)): Promise<Judged> {
  const base = { company_id: c.company_id, segment: c.segment, country: c.country }
  const site = host(c.website)
  const seen = site ? await readSite(site) : null
  if (!seen?.read) return { ...base, right_company: 'unknown', working_contact: 'unknown', named_person: 'unknown', pages: seen?.pages.length ?? 0, judged_at: now(), unread: seen ? seen.reason || 'home_not_read' : 'no_website' }
  const html = seen.pages.map(p => revealEmails(p)).join('\n'), lower = html.toLowerCase(), text = plainText(html, 2_000_000), words = fold(text.replace(ADDRESS, ' '))
  let working = false, named = false
  for (const k of c.contacts) {
    const q = k.email ? classifyAddress({ email: k.email, website: c.website, person: k.person, source: k.source, seen_at: k.seen_at }) : null
    const emailWorks = !!q && lower.includes(q.email) && (await checkDomainMx(q.domain, lookup, now())).verdict === 'mx_found'
    if (emailWorks || (k.phone && phonePrinted(k.phone, c.country, text, html))) working = true
    if (q?.kind === 'person' && lower.includes(q.email) && words.includes(fold(k.person!))) named = true
  }
  const v = (ok: boolean): Verdict => ok ? 'pass' : 'fail'
  return { ...base, right_company: v(nameOnPage(c.name, seen.homeNorm, seen.heading)), working_contact: v(working), named_person: v(named), pages: seen.pages.length, judged_at: now() }
}

/** One segment in one country; the total row has neither (null), and the table prints it as all. */
export interface CellRates { segment: string | null; country: string | null; companies: number; read: number; right_company: number; working_contact: number; named_person: number }

/** Passes and companies read for each segment and country, sorted, then one row for all of them. */
export function rates(judged: Iterable<Judged>): CellRates[] {
  const cells = new Map<string, CellRates & { segment: string; country: string }>(), all: CellRates = { segment: null, country: null, companies: 0, read: 0, right_company: 0, working_contact: 0, named_person: 0 }
  for (const j of judged) {
    const key = `${j.segment}\u0000${j.country}`
    const cell = cells.get(key) ?? { segment: j.segment, country: j.country, companies: 0, read: 0, right_company: 0, working_contact: 0, named_person: 0 }
    cells.set(key, cell)
    for (const r of [cell, all]) {
      r.companies++
      if (j.right_company === 'unknown') continue
      r.read++
      if (j.right_company === 'pass') r.right_company++
      if (j.working_contact === 'pass') r.working_contact++
      if (j.named_person === 'pass') r.named_person++
    }
  }
  return [...[...cells.values()].sort((a, b) => a.segment.localeCompare(b.segment) || a.country.localeCompare(b.country)), all]
}

/** The published table: counts and rates only. */
export function ratesTable(cells: CellRates[]): string {
  const rate = (n: number, of: number) => of ? `${n} (${Math.round(n / of * 100)}%)` : `${n} (-)`
  return ['| Segment | Country | Companies | Site read | Right company | Working contact | Named person |', '|---|---|---|---|---|---|---|',
    ...cells.map(c => `| ${c.segment ?? 'all'} | ${c.country ?? 'all'} | ${c.companies} | ${c.read} | ${rate(c.right_company, c.read)} | ${rate(c.working_contact, c.read)} | ${rate(c.named_person, c.read)} |`)].join('\n')
}
