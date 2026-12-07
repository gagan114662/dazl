// What a first-time visitor typed on the public home page (what they sell, their website, who buys it) is kept in their
// own browser under one key. After sign-up the first-run steps read it once so the person does not type it again
// (GetFoolish/dazl-qa#4). It never leaves the browser from here: the first-run screen only puts it in the fields the
// person sees, and the existing profile save sends what those fields hold.

export const KEPT_OFFER_KEY = 'dazl.draft-offer.v1'
export const KEPT_OFFER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
// A browser clock can be a little off; a time further ahead than this is not a real save time.
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000
const OFFER_MAX = 1200
const WEBSITE_MAX = 300
const BUYER_MAX = 300

export interface KeptOffer { offer: string; website: string; buyer: string }
type Reads = Pick<Storage, 'getItem'>
type Removes = Pick<Storage, 'removeItem'>

const cap = (s: string, max: number) => s.trim().slice(0, max).trim()

// The kept offer, or null when there is none worth using: no key, not the expected shape, an empty offer, saved more
// than 7 days ago, or stamped more than a day in the future. Storage that throws (blocked, private window) reads as none.
export function readKeptOffer(storage: Reads | null | undefined, now: number): KeptOffer | null {
  try {
    const raw = storage?.getItem(KEPT_OFFER_KEY)
    if (typeof raw !== 'string') return null
    const v: unknown = JSON.parse(raw)
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const { offer, website, buyer, at } = v as Record<string, unknown>
    if (typeof offer !== 'string' || typeof website !== 'string' || typeof buyer !== 'string') return null
    if (typeof at !== 'number' || !Number.isFinite(at) || !Number.isFinite(now)) return null
    if (now - at > KEPT_OFFER_MAX_AGE_MS || at - now > FUTURE_SLACK_MS) return null
    const kept = { offer: cap(offer, OFFER_MAX), website: cap(website, WEBSITE_MAX), buyer: cap(buyer, BUYER_MAX) }
    return kept.offer ? kept : null
  } catch { return null }
}

export function clearKeptOffer(storage: Removes | null | undefined): void {
  try { storage?.removeItem(KEPT_OFFER_KEY) } catch { /* nothing to clear, or storage is blocked */ }
}

// The offer shortened to a field's limit: whole words where there is a word boundary to cut at, never more than `max`.
export function fitSells(offer: string, max: number): string {
  const text = offer.replace(/\s+/g, ' ').trim()
  if (!(max > 0)) return ''
  if (text.length <= max) return text
  const head = text.slice(0, max)
  // The cut falls between two words: nothing is split. Otherwise go back to the last space, if there is one.
  const whole = text[max] === ' ' ? head : head.slice(0, Math.max(0, head.lastIndexOf(' ')))
  return (whole || head).replace(/[\s,;:]+$/, '')
}

// The browser's own storage, or null where there is none or it is blocked.
export function keptOfferStorage(): Storage | null {
  try { return globalThis.localStorage ?? null } catch { return null }
}
