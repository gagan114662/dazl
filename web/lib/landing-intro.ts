import { sellerInput } from './welcome.ts'

// A visitor's unsaved introduction stays in this tab. No query parameters,
// cookies, profile writes or automatic model requests during sign-in.
type TabStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
const KEY = 'dazl:landing-introduction'
const TTL = 10 * 60 * 1000

export function saveIntroduction(storage: TabStore, text: string, now = Date.now()): boolean {
  try {
    storage.removeItem(KEY)
    if ('error' in sellerInput(text)) return false
    storage.setItem(KEY, JSON.stringify({ text: text.trim().replace(/\s+/g, ' '), at: now }))
    return true
  } catch { return false }
}

export function takeIntroduction(storage: TabStore, now = Date.now()): string {
  try {
    const raw = storage.getItem(KEY)
    storage.removeItem(KEY)
    if (!raw) return ''
    const draft = JSON.parse(raw)
    if (!Number.isFinite(draft?.at) || draft.at > now || now - draft.at >= TTL) return ''
    return typeof draft.text === 'string' && !('error' in sellerInput(draft.text)) ? draft.text : ''
  } catch { return '' }
}
