// First run: infer likely customers from a seller, then preview the actual search before committing it.
// Client-safe: no server imports, network, or model calls.

import { SIGNAL_LABEL, SKIP_LABEL } from './scan/brief-parts.ts'
import { INTRODUCTION_MAX, offerLine } from './offer-line.ts'

export interface WelcomeRead { sells: string; summary: string; who: string[]; industries: string[]; sizes: string[]; where: string[]; signals: string[]; exclude: string[]; source: string }
const text = (v: unknown, max = 200): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
// Match normalizeIcp's 160-character items. Shortening a rule here also shortens the profile used to verify the save.
const list = (v: unknown, max = 8): string[] => [...new Set((Array.isArray(v) ? v : []).map(x => text(x, 160)).filter(Boolean))].slice(0, max)

// Words that tie a buyer to a place. Without one of these the place is part of the name and stays.
const PLACED = '(?:(?:based|located|operating|working)\\s+)?(?:in|near|around|across|throughout|within|of|from|serving|en|\u00e0|au|aux|dans|em|no|na|a|im|bei|aus)'
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const fold = (s: string) => s.toLowerCase()

/** A place inside or before another one ("Porto" beside "Porto, Portugal") is the same place said twice. */
function distinctPlaces(where: string[]): string[] {
  return where.filter((place, i) => !where.some((other, j) => j !== i && (fold(other).startsWith(fold(place) + ',') || (fold(other) === fold(place) && j < i))))
}

/** The audience ends with its places, so a buyer group does not name them again. */
function withoutPlaces(groups: string[], where: string[]): string[] {
  const names = [...new Set(where.flatMap(place => [place, ...place.split(',').map(part => part.trim())]))].filter(Boolean).sort((a, b) => b.length - a.length).map(escape).join('|')
  if (!names) return groups
  const places = `(?:${names})(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+(?:and|&)\\s+)(?:${names}))*`
  const after = new RegExp(`(?:\\s+${PLACED}\\s+(?:the\\s+)?${places}|\\s*\\(${places}\\)|\\s*,\\s*${places})\\s*$`, 'iu')
  // Before a "who ..." clause too. Not "of" or "from": those can say who the people are, not where.
  const inside = new RegExp(`\\s+(?:(?:based|located|operating|working)\\s+)?(?:in|near|around|across|throughout|within|serving)\\s+(?:the\\s+)?${places}(?=\\s*,?\\s+(?:who|that|which|whose)\\b)`, "giu")
  // Before the group only when an ordinary word follows: "Paris hotels", never the "Paris" of a proper name.
  const before = new RegExp(`^${places}(?:-based)?\\s+(?=\\p{Ll})`, 'u')
  return [...new Set(groups.map(group => {
    const bare = group.replace(after, '').replace(inside, '').replace(before, '').trim()
    return bare.length < 3 ? group : bare === group ? group : bare[0].toUpperCase() + bare.slice(1)
  }))]
}

/** The site read's answer (POST /api/scan/icp-from-url), or null when it wrote no profile to confirm. */
export function welcomeRead(body: unknown): WelcomeRead | null {
  const j = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const icp = (j.icp && typeof j.icp === 'object' ? j.icp : null) as Record<string, unknown> | null
  const summary = text(icp?.summary, 1200), sells = offerLine(j.sells)
  if (!icp || !summary || sells.length < 3) return null
  const where = distinctPlaces(list(icp.where))
  return { sells, summary, who: withoutPlaces(list(icp.who), where), industries: withoutPlaces(list(icp.industries), where), sizes: list(icp.sizes), where, signals: list(icp.signals), exclude: list(icp.exclude, 6), source: text(j.source, 300) }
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
  if (value.length < 3) return { error: 'Describe your business in a sentence or two, or enter your website.' }
  if (value.length > INTRODUCTION_MAX) return { error: `Your description is ${value.length} characters. Shorten it to ${INTRODUCTION_MAX} or fewer, or enter your website.` }
  return { description: value }
}

/** The length to show under the field while someone describes the business, or null for an empty field or a website. */
export function introductionLength(raw: string): number | null {
  const length = raw.trim().replace(/\s+/g, ' ').length
  return length === 0 || 'url' in sellerInput(raw) ? null : length
}

const join = (items: string[]): string => items.length <= 1 ? (items[0] ?? '') : items.slice(0, -1).join(', ') + ' and ' + items.at(-1)

/** The place as the suggested search ends with it. The Leads page reads the same text back (#1601). */
export const welcomePlace = (where: string[]): string => where.length ? ', ' + join(where) : ''

/** Preserve the whole location. Prefer buyer groups to optional details. The saved
 * target is projected from the same choices, never from unshown alternatives. */
function suggestion(read: WelcomeRead) {
  const buyers = read.who.length ? read.who : read.industries
  const place = welcomePlace(read.where)
  const industry = read.who.length && read.industries.length ? ' in ' + join(read.industries) : ''
  const size = read.sizes.length ? ', ' + join(read.sizes) : ''
  // Leave room for what to skip, so the search and its exclusions are sent together. When they cannot both fit, the search wins:
  // the saved target still carries every exclusion.
  const skip = read.exclude.length ? ('. ' + SKIP_LABEL + read.exclude.join('; ')).length : 0
  for (const limit of [600 - skip, 600]) for (let count = buyers.length; count > 0; count--) {
    const groups = buyers.slice(0, count)
    for (const detail of [industry + size, industry, '']) {
      const query = join(groups) + detail + place
      if (query.length > limit) continue
      const who = read.who.length ? groups : []
      const industries = !read.who.length ? groups : industry && detail ? read.industries : []
      const sizes = size && detail === industry + size ? read.sizes : []
      const complete = groups.length === buyers.length && industries.length === read.industries.length && sizes.length === read.sizes.length
      const summary = complete ? read.summary : query.slice(0, 300).trimEnd()
      return { query, buyer: { summary, who, industries, sizes, where: read.where, signals: read.signals, exclude: read.exclude } }
    }
  }
  return null
}

/** The same suggestion for reading: the buyers, then each other choice on its own labelled line. */
export function welcomeAudience(read: WelcomeRead): { buyers: string; rows: { label: string; text: string }[] } | null {
  const buyer = suggestion(read)?.buyer
  if (!buyer) return null
  const rows = [{ label: 'Industry', items: buyer.who.length ? buyer.industries : [] }, { label: 'Size', items: buyer.sizes }, { label: 'Where', items: buyer.where }]
  // Each audience is a phrase of its own with its own "and"s, so they are set apart by a dot, not run together (#2491).
  return { buyers: (buyer.who.length ? buyer.who : buyer.industries).join(' · '), rows: rows.filter(r => r.items.length).map(r => ({ label: r.label, text: join(r.items) })) }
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
  const signals = [...buyer.signals ?? []], exclude = [...buyer.exclude ?? []]
  const suggested = search === suggestion(read)?.query
  // The brief has 600 characters. A search the person wrote or chose filters for is never shortened behind their back: they are asked
  // to. dazl's own suggestion must never stop them, so its signs, then its exclusions, are left out whole and from the end. Nothing is
  // lost: the saved target holds them all, and the search adds the target's filters to the brief (lib/scan/brief-parts.ts).
  for (;;) {
    const brief = [search, signals.length ? SIGNAL_LABEL + signals.join('; ') : '', exclude.length ? SKIP_LABEL + exclude.join('; ') : ''].filter(Boolean).join('. ')
    if (brief.length <= 600) return brief
    if (!suggested) return null
    if (signals.length) signals.pop()
    else exclude.pop()
  }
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
