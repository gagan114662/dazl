import { MAX_QUERY } from './scan/icp.ts'

// A request handed to the search form by another page of the app in the same tab (the leads page's widen action,
// lib/scan/window-notice.ts). Like the landing introduction (lib/landing-intro.ts) it stays in this tab: never in the
// address, so a request does not reach server logs or browser history. The form only shows it; nothing is sent or run
// until the user presses Start search.
type TabStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const KEY = 'dazl:search-draft'
const TTL = 10 * 60 * 1000

const usable = (text: unknown): text is string => typeof text === 'string' && text.trim().length >= 3 && text.trim().length <= MAX_QUERY

export function saveSearchDraft(storage: TabStore, text: string, now = Date.now()): boolean {
  try {
    storage.removeItem(KEY)
    if (!usable(text)) return false
    storage.setItem(KEY, JSON.stringify({ text: text.trim(), at: now }))
    return true
  } catch { return false }
}

// Read once: a later visit to the form starts empty.
export function takeSearchDraft(storage: TabStore, now = Date.now()): string {
  try {
    const raw = storage.getItem(KEY)
    storage.removeItem(KEY)
    if (!raw) return ''
    const draft = JSON.parse(raw)
    if (!Number.isFinite(draft?.at) || draft.at > now || now - draft.at >= TTL) return ''
    return usable(draft.text) ? draft.text : ''
  } catch { return '' }
}
