// Stage 2 of a search: the best companies of the list that still lack a dated reason, a named person or that person's email
// are given to a Claude Code worker on the search host (ops/agent_worker.py). Nothing it says is shown until this file has
// read the cited page itself and found the words there. Off unless DAZL_STAGE2=1, and then only for the internal test
// accounts named in DAZL_STAGE2_TEST_USERS, because the worker runs on the operator's subscription. Nothing here saves a
// lead, drafts or sends anything.
import { createHash } from 'node:crypto'
import { fetchPublicHtml } from '../net/public-fetch.ts'
import type { ListedCompany } from './company-base.ts'

const MOST = 10
export const BEST = 8
const MAX_PAGES = 30

export type AskedCompany = { id: string; name: string; website: string; city: string | null; region: string | null; country: string | null }
export type Stage2Config = { url: string; token: string }
export type Stage2State = 'running' | 'done' | 'failed' | 'busy' | 'none' | 'unavailable'
export type Stage2Run = { state: Stage2State; companies?: AskedCompany[]; leads?: unknown[]; turns?: number; cost_usd?: number }
export type VerifiedLead = {
  id: string; company: string
  why_now: { summary: string; quote: string; url: string; date: string | null } | null
  person: { name: string; role: string; quote: string; url: string } | null
  email: { address: string; url: string; belongs_to: 'person' | 'company' } | null
}

export function stage2Config(tenantId: string, env: Record<string, string | undefined> = process.env): Stage2Config | null {
  const url = env.DAZL_STAGE2_URL?.replace(/\/$/, ''), token = env.DAZL_STAGE2_TOKEN
  const tester = (env.DAZL_STAGE2_TEST_USERS ?? '').split(',').some(id => id.trim() === tenantId && id.trim() !== '*')
  return env.DAZL_STAGE2 === '1' && url && token && tester ? { url, token } : null
}

export const enrichKey = (tenantId: string, jobId: string): string => createHash('sha256').update(`${tenantId}\n${jobId}`).digest('hex')

/** Names the account's own folder of run traces on the worker. */
export const tenantKey = (tenantId: string): string => createHash('sha256').update(tenantId).digest('hex')

/** The best companies first, as the list ranks them. The list carries no date and no person, so each of them has gaps. */
export function pickGaps(companies: ListedCompany[], most = BEST): AskedCompany[] {
  return companies.filter(c => c.own_site && c.website).slice(0, Math.min(most, MOST))
    .map(c => ({ id: c.id, name: c.name, website: c.website!, city: c.city, region: c.region, country: c.country }))
}

const STATES = new Set(['running', 'done', 'failed'])
async function call(config: Stage2Config, path: string, fetchImpl: typeof fetch, body?: unknown): Promise<Stage2Run> {
  try {
    const response = await fetchImpl(`${config.url}${path}`, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(8000),
      headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (response.status === 429) return { state: 'busy' }
    if (response.status === 404 && body === undefined) return { state: 'none' }
    if (!response.ok) return { state: 'unavailable' }
    const run = await response.json() as Stage2Run
    return STATES.has(run?.state) ? run : { state: 'unavailable' }
  } catch { return { state: 'unavailable' } }
}
export const startEnrich = (config: Stage2Config, job: { key: string; tenant: string; request: string; companies: AskedCompany[] }, fetchImpl: typeof fetch = fetch) => call(config, '/enrich', fetchImpl, job)
export const readEnrich = (config: Stage2Config, key: string, fetchImpl: typeof fetch = fetch) => call(config, `/enrich/${key}`, fetchImpl)

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', commat: '@', period: '.' }
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all
  const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))
  return n <= 0x10ffff ? String.fromCodePoint(n) : all
})
// Spacing is dropped on both sides: a quote may run across tags and line breaks.
const squash = (s: string) => decode(s).normalize('NFKC').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, '').toLowerCase()
const visible = (html: string) => squash(html.replace(/<!--[\s\S]*?-->|<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<[^>]*>/g, ''))

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
/** The day a written date names, only when it names one without doubt (no bare numbers such as 3/4/2026). */
function writtenDay(s: string): string | null {
  const iso = /\b(\d{4})-(\d{2})-(\d{2})/.exec(s)
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
  const mdy = /\b([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})\b/i.exec(s), dmy = /\b(\d{1,2})(?:st|nd|rd|th)? ([a-z]{3,9})\.?,? (\d{4})\b/i.exec(s)
  const [name, day, year] = mdy ? [mdy[1], mdy[2], mdy[3]] : dmy ? [dmy[2], dmy[1], dmy[3]] : []
  const month = MONTHS.indexOf(name?.slice(0, 3).toLowerCase() ?? '') + 1
  return month ? `${year}-${String(month).padStart(2, '0')}-${day!.padStart(2, '0')}` : null
}

const str = (v: unknown, max = 500): string => typeof v === 'string' ? v.trim().slice(0, max) : ''
const record = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const host = (url: string): string => { try { const u = new URL(url); return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase().replace(/^www\./, '') : '' } catch { return '' } }
const sameSite = (a: string, b: string) => !!a && (a === b || a.endsWith(`.${b}`))

export type ReadPage = (url: string) => Promise<string | null>
const readPublic: ReadPage = async url => {
  const page = await fetchPublicHtml(url, { maxBytes: 2 * 1024 * 1024, timeoutMs: 10_000 })
  return 'html' in page ? page.html : null
}

export async function verifyLeads(leads: unknown[], asked: AskedCompany[], deps: { readPage?: ReadPage; now?: number } = {}): Promise<VerifiedLead[]> {
  const pages = new Map<string, Promise<string | null>>()
  const read = (url: string) => {
    let page = pages.get(url)
    if (!page && host(url) && pages.size < MAX_PAGES) pages.set(url, page = (deps.readPage ?? readPublic)(url).catch(() => null))
    return page ?? Promise.resolve(null)
  }
  const today = new Date(deps.now ?? Date.now()).toISOString().slice(0, 10)
  const out: VerifiedLead[] = []
  for (const company of asked.slice(0, MOST)) {
    const raw = record(leads.find(l => record(l).id === company.id))
    const site = host(company.website), name = squash(company.name)
    // A page on the company's own site, or one that names it: otherwise the words may be about somebody else.
    const about = async (url: string) => {
      const html = await read(url)
      return html && (sameSite(host(url), site) || visible(html).includes(name)) ? html : null
    }
    const lead: VerifiedLead = { id: company.id, company: company.name, why_now: null, person: null, email: null }

    const why = record(raw.why_now), whyQuote = str(why.quote), whyUrl = str(why.url)
    const whyPage = squash(whyQuote).length >= 12 ? await about(whyUrl) : null
    if (whyPage && visible(whyPage).includes(squash(whyQuote))) {
      const date = str(why.date, 10), written = str(why.date_as_written, 60)
      // The day must be on the page, in the words given or as the day itself (markup dates included).
      const shown = /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= today &&
        (written ? writtenDay(written) === date && squash(whyPage).includes(squash(written)) : whyPage.includes(date))
      lead.why_now = { summary: str(why.summary, 300), quote: whyQuote, url: whyUrl, date: shown ? date : null }
    }

    const person = record(raw.person), who = str(person.name, 120), quote = str(person.quote), url = str(person.url)
    const bare = who.replace(/^(dr|mr|mrs|ms)\.? /i, '').split(/[,(]/)[0].trim()
    const personPage = bare.includes(' ') && squash(quote).includes(squash(bare)) ? await about(url) : null
    if (personPage && visible(personPage).includes(squash(quote))) lead.person = { name: who, role: str(person.role, 120), quote, url }

    const email = record(raw.email), address = str(email.address, 254).toLowerCase(), emailUrl = str(email.url)
    const emailPage = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(address) ? await about(emailUrl) : null
    // The address must be printed there, and be the company's own domain or listed on the company's own site.
    if (emailPage && squash(emailPage).includes(address) && (sameSite(address.split('@')[1], site) || sameSite(host(emailUrl), site))) {
      const [first = '', ...rest] = bare.normalize('NFKD').replace(/[^a-zA-Z ]/g, '').toLowerCase().split(' ')
      const last = rest.at(-1) ?? '', local = address.split('@')[0].replace(/[^a-z]/g, '')
      const theirs = !!lead.person && !!last && [first, last, first + last, last + first, first[0] + last, first + last[0]].includes(local)
      lead.email = { address, url: emailUrl, belongs_to: theirs ? 'person' : 'company' }
    }
    if (lead.why_now || lead.person || lead.email) out.push(lead)
  }
  return out
}
