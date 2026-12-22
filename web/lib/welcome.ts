// First run: infer likely customers from a seller, then preview the actual search before committing it.
// Client-safe: no server imports, network, or model calls.

import { SIGNAL_LABEL, SKIP_LABEL } from './scan/brief-parts.ts'

export interface WelcomeRead { sells: string; summary: string; who: string[]; industries: string[]; sizes: string[]; where: string[]; signals: string[]; exclude: string[]; source: string }
const text = (v: unknown, max = 200): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
// Match normalizeIcp's 160-character items. Shortening a rule here also shortens the profile used to verify the save.
const list = (v: unknown, max = 8): string[] => [...new Set((Array.isArray(v) ? v : []).map(x => text(x, 160)).filter(Boolean))].slice(0, max)

/** The site read's answer (POST /api/scan/icp-from-url), or null when it wrote no profile to confirm. */
export function welcomeRead(body: unknown): WelcomeRead | null {
  const j = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const icp = (j.icp && typeof j.icp === 'object' ? j.icp : null) as Record<string, unknown> | null
  const summary = text(icp?.summary, 1200), sells = text(j.sells, 150)
  if (!icp || !summary || sells.length < 3) return null
  return { sells, summary, who: list(icp.who), industries: list(icp.industries), sizes: list(icp.sizes), where: list(icp.where), signals: list(icp.signals), exclude: list(icp.exclude, 6), source: text(j.source, 300) }
}

/** The name to greet: the first word of the account's name, else nothing (never a guess from the email address). */
export function firstName(name: unknown): string {
  const first = text(name, 80).split(' ')[0] ?? ''
  return /^\p{L}[\p{L}'’-]{0,29}$/u.test(first) ? first : ''
}

/** One input, two mutually exclusive routes. Never fetch a sentence or a non-web scheme. */
export function sellerInput(raw: string): { url: string } | { description: string } | { error: string } {
  const value = raw.trim().replace(/\s+/g, ' ')
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^[^\s/]+\.[^\s/]+(?:\/\S*)?$/.test(value)) {
    try {
      const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`)
      if (url.href.replace(/^http:/i, 'https:').length <= 200 && !/\s/.test(value) && !url.username && !url.password && url.hostname.includes('.') && !url.port) return { url: value }
    } catch { /* malformed URL */ }
    return { error: 'Enter a public website address or describe your business in a sentence.' }
  }
  if (value.length < 3 || value.length > 600) return { error: 'Describe your business in 3 to 600 characters, or enter your website.' }
  return { description: value }
}

const join = (items: string[]): string => items.length <= 1 ? (items[0] ?? '') : items.slice(0, -1).join(', ') + ' and ' + items.at(-1)

/** The place as the suggested search ends with it. The Leads page reads the same text back (#1601). */
export const welcomePlace = (where: string[]): string => where.length ? ', ' + join(where) : ''

const withoutRepeatedPlace = (value: string, where: string[]): string => {
  let answer = value
  for (const item of where) {
    const place = item.trim()
    if (!place) continue
    const escaped = place.replace(/[\^$.*+?()[\]{}|\\]/g, '\\$&')
    const placeWithBased = escaped + '(?:[-–—\\s]+based)?'
    answer = answer.replace(new RegExp('\\s+(?:in|near|around|within)\\s+' + placeWithBased + '(?![\\p{L}\\p{N}])', 'giu'), '')
    answer = answer.replace(new RegExp('(?<![\\p{L}\\p{N}])' + placeWithBased + '(?![\\p{L}\\p{N}])', 'giu'), '')
  }
  return answer.replace(/\s+,/g, ',').replace(/,\s*(?=,|$)/g, '').replace(/\s{2,}/g, ' ').replace(/^[,\s]+|[,\s]+$/g, '').trim()
}

/** Preserve the whole location once. Prefer buyer groups to optional details. The saved
 * target is projected from the same choices, never from unshown alternatives. */
function suggestion(read: WelcomeRead) {
  const buyers = (read.who.length ? read.who : read.industries).map(value => withoutRepeatedPlace(value, read.where)).filter(Boolean)
  const normalizedIndustries = read.industries.map(value => withoutRepeatedPlace(value, read.where)).filter(Boolean)
  const place = welcomePlace(read.where)
  const industry = read.who.length && normalizedIndustries.length ? ' in ' + join(normalizedIndustries) : ''
  const size = read.sizes.length ? ', ' + join(read.sizes) : ''
  for (let count = buyers.length; count > 0; count--) {
    const groups = buyers.slice(0, count)
    for (const detail of [industry + size, industry, '']) {
      const query = join(groups) + detail + place
      if (query.length > 600) continue
      const who = read.who.length ? groups : []
      const industries = !read.who.length ? groups : industry && detail ? normalizedIndustries : []
      const sizes = size && detail === industry + size ? read.sizes : []
      const complete = groups.length === buyers.length && industries.length === normalizedIndustries.length && sizes.length === read.sizes.length
      const summary = complete ? read.summary : query.slice(0, 300).trimEnd()
      return { query, buyer: { summary, who, industries, sizes, where: read.where, signals: read.signals, exclude: read.exclude } }
    }
  }
  return null
}

export function welcomeQuery(read: WelcomeRead): string | null {
  return suggestion(read)?.query ?? null
}

// Match the profile writer: formatting pasted into the search field is not a change of audience.
export const welcomeSearch = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()

type KeepCriteria = { signals: boolean; exclude: boolean }

/** Some search providers read only the brief. Give them the same visible constraints as the saved target. */
export function firstSearchBrief(read: WelcomeRead, query: string, keep?: KeepCriteria): string | null {
  const search = welcomeSearch(query)
  const buyer = welcomeBuyer(read, search, keep)
  const parts = [search]
  if (buyer.signals?.length) parts.push(SIGNAL_LABEL + buyer.signals.join('; '))
  if (buyer.exclude?.length) parts.push(SKIP_LABEL + buyer.exclude.join('; '))
  const brief = parts.join('. ')
  return brief.length <= 600 ? brief : null
}

/** A rewritten audience keeps only criteria the seller explicitly selected for it. */
export function welcomeBuyer(read: WelcomeRead, query: string, keep?: KeepCriteria) {
  const search = welcomeSearch(query)
  const preview = suggestion(read)
  if (preview && search === preview.query) return preview.buyer
  // The display summary is bounded to 300 characters. The full edit can carry a location or exclusion at the end.
  const summary = search.slice(0, 300).trimEnd()
  return {
    summary,
    ...(summary !== search ? { request: search } : {}),
    ...(keep?.signals === true ? { signals: read.signals } : {}),
    ...(keep?.exclude === true ? { exclude: read.exclude } : {}),
  }
}

/** Check the saved target, not merely its summary. The profile writer fills missing lists with []. */
export function savedWelcomeBuyer(value: unknown, expected: ReturnType<typeof welcomeBuyer>): boolean {
  if (!value || typeof value !== 'object') return false
  const actual = value as Record<string, unknown>
  if (actual.summary !== expected.summary || actual.request !== ('request' in expected ? expected.request : undefined)) return false
  for (const key of ['who', 'industries', 'sizes', 'where', 'signals', 'exclude'] as const) {
    const wanted = key === 'signals' || key === 'exclude' ? expected[key] ?? [] : 'who' in expected ? expected[key] : []
    const stored = actual[key] === undefined ? [] : actual[key]
    if (!Array.isArray(stored) || stored.length !== wanted.length || stored.some((v, i) => v !== wanted[i])) return false
  }
  return true
}

const READ_FAILED: Record<string, string> = {
  invalid: 'That does not look like a website address. Check it and try again.',
  not_public: 'That address is not a public website. Check it and try again.',
  js_only: 'That site showed no readable text, so dazl could not learn from it. Describe what you sell instead.',
  not_html: 'That address did not return a web page. Check it and try again.',
}
/** Why the site could not be read, in plain words: the route's own sentence, a known reason, or one general line. */
export function readFailure(status: number, body: unknown): string {
  const j = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  if (j.trial === 'read_failed') return 'This attempt counted toward your trial, but I couldn’t suggest customers. Another attempt may use another trial read.'
  if (status === 429) return 'That site was read several times in the last hour. Describe what you sell instead, or try again later.'
  const own = typeof j.message === 'string' && /\s/.test(j.message.trim()) ? j.message.trim() : ''
  return own || READ_FAILED[typeof j.error === 'string' ? j.error : ''] || 'dazl could not read that site just now. Try again, or describe what you sell instead.'
}

/** Where Home sends an account that has not said what it sells; a person who chose to skip is not sent again this visit. */
export const WELCOME_HREF = '/app/welcome'
export const WELCOME_SKIPPED_KEY = 'dazl-welcome-skipped'
