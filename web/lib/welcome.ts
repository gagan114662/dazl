// First-run setup (/app/welcome): the website is read once, and each thing dazl needs is asked as one card with the answers
// the site already gave ticked. Client-safe: no server imports. Nothing here invents an answer: an option is ticked only
// when the site read returned it, and a list the read left empty is asked open or skipped.

export interface WelcomeRead { sells: string; summary: string; who: string[]; industries: string[]; sizes: string[]; where: string[]; signals: string[]; exclude: string[]; source: string }
export type CardId = 'who' | 'where' | 'industries' | 'sizes' | 'signals'
export interface WelcomeCard { id: CardId; title: string; note?: string; options: string[]; ticked: string[]; required: boolean; placeholder: string }
export type Picks = Record<CardId, string[]>

const text = (v: unknown, max = 200): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '')
const list = (v: unknown, max = 8): string[] => [...new Set((Array.isArray(v) ? v : []).map(x => text(x, 120)).filter(Boolean))].slice(0, max)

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

export const SIZE_BANDS = ['1-10 employees', '11-50 employees', '51-200 employees', '201-500 employees', '501-1,000 employees', 'More than 1,000 employees']

/** The cards, in order (docs/SPEC.md: the placeholders name no example industry, role or place). Who buys and where are always asked (a search needs both); a card with nothing to show is left out. */
export function welcomeCards(read: WelcomeRead): WelcomeCard[] {
  const sizes = read.sizes.filter(s => !SIZE_BANDS.includes(s))
  const cards: WelcomeCard[] = [
    { id: 'who', title: 'Who buys from you?', options: read.who, ticked: read.who, required: true, placeholder: 'The role that buys, and the kind of business' },
    { id: 'where', title: 'Where are they?', note: 'A town, region or country. dazl searches there.', options: read.where, ticked: read.where, required: true, placeholder: 'Town, region or country' },
    { id: 'industries', title: 'Which industries fit your customers?', options: read.industries, ticked: read.industries, required: false, placeholder: 'An industry your customers work in' },
    { id: 'sizes', title: 'What size of company?', note: 'Leave all unticked for any size.', options: [...sizes, ...SIZE_BANDS], ticked: read.sizes, required: false, placeholder: '' },
    { id: 'signals', title: 'What shows they need you now?', note: 'dazl looks for these in public pages and shows the proof with each lead.', options: read.signals, ticked: read.signals, required: false, placeholder: 'Opening a new location' },
  ]
  // industries and signals are confirmations of what the site said: with nothing read there is nothing to confirm
  return cards.filter(c => c.required || c.id === 'sizes' || c.options.length > 0)
}

/** The cards whose answers the first search is made of. Once the last of them is confirmed the search can start, and any card
 *  after it (what shows they need you now) is answered while the search is already running. -1: no card left to answer meanwhile. */
const SEARCH_CARDS: CardId[] = ['who', 'where', 'industries', 'sizes']
export function searchStartsAfter(cards: WelcomeCard[]): number {
  const last = cards.reduce((at, c, i) => SEARCH_CARDS.includes(c.id) ? i : at, -1)
  return last >= 0 && last + 1 < cards.length ? last : -1
}

export const startingPicks = (cards: WelcomeCard[]): Picks => {
  const picks: Picks = { who: [], where: [], industries: [], sizes: [], signals: [] }
  for (const c of cards) picks[c.id] = [...c.ticked]
  return picks
}

const join = (items: string[]): string => items.length <= 1 ? (items[0] ?? '') : items.slice(0, -1).join(', ') + ' and ' + items.at(-1)

/** The one sentence the search is started with, in the words the person ticked. Null until who and where are answered. */
export function welcomeQuery(picks: Picks): string | null {
  if (!picks.who.length || !picks.where.length) return null
  let q = join(picks.who.slice(0, 4))
  if (picks.industries.length) q += ' in ' + join(picks.industries.slice(0, 4))
  if (picks.sizes.length) q += ', ' + join(picks.sizes.slice(0, 3))
  q += ', ' + join(picks.where.slice(0, 3))
  return q.slice(0, 600)
}

/** The buyer profile saved with the account: the site's summary and exclusions, and the person's own ticks. */
export function welcomeBuyer(read: WelcomeRead, picks: Picks): Record<string, unknown> {
  return { summary: read.summary, who: picks.who, industries: picks.industries, sizes: picks.sizes, where: picks.where, signals: picks.signals, exclude: read.exclude }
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
  if (status === 429) return 'That site was read several times in the last hour. Describe what you sell instead, or try again later.'
  const own = typeof j.message === 'string' && /\s/.test(j.message.trim()) ? j.message.trim() : ''
  return own || READ_FAILED[typeof j.error === 'string' ? j.error : ''] || 'dazl could not read that site just now. Try again, or describe what you sell instead.'
}

/** Where Home sends an account that has not said what it sells; a person who chose to skip is not sent again this visit. */
export const WELCOME_HREF = '/app/welcome'
export const WELCOME_SKIPPED_KEY = 'dazl-welcome-skipped'
