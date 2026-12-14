// "Read from my website" on the Business page (app/app/business/business-client.tsx): what the read's answer does to the
// open form. Client-safe (no server imports). It only fills the form: nothing is saved until the person presses Save.
import { knownErrorCopy } from './error-copy.ts'

export interface SiteReadForm { business_name: string; sells: string; website: string; summary: string; who: string; industries: string; sizes: string; where: string; signals: string; exclude: string }
const LISTS = ['who', 'industries', 'sizes', 'where', 'signals', 'exclude'] as const

// The address typed in the Website field, as the read needs it. Refused here, before any request, when it cannot be a site.
export function siteReadAddress(raw: string): { url: string } | { error: string } {
  const typed = raw.trim()
  const none = { error: 'Type your website address in the Website field first, for example https://yourcompany.com.' }
  if (!typed) return none
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`
  try {
    const u = new URL(url)
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname.includes('.') || /\s/.test(typed)) return none
  } catch { return none }
  return { url }
}

const FAILED: Record<string, string> = {
  invalid: 'That does not look like a website address. Check the Website field and try again.',
  not_public: 'That address is not a public website, so it was not read. Check the Website field.',
  js_only: 'The site did not show any readable text without running its scripts, so nothing was filled in. Fill the profile in by hand.',
  not_html: 'That address did not return a web page, so nothing was filled in. Check the Website field.',
  intelligence_unavailable: 'Your saved targeting could not be read just now, so the site was not read. Try again in a moment.',
  intelligence_capacity: 'Your saved targeting is too large to combine with a new read, so nothing was filled in. Edit the profile by hand.',
}
const GENERIC = 'The site could not be read just now, so nothing was filled in. Try again in a moment, or fill the profile in by hand.'
const text = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '')

export function siteReadFill(form: SiteReadForm, status: number, body: unknown): { ok: boolean; form: SiteReadForm; message: string } {
  const j = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const failed = (message: string) => ({ ok: false, form, message })
  if (status === 429) return failed('Your site was read several times in the last hour. Wait a while before reading it again.')
  if (status !== 200) {
    const code = typeof j.error === 'string' ? j.error : ''
    // The route's own sentence when it sent one; the shared copy for a known code; never a raw code.
    const own = typeof j.message === 'string' && /\s/.test(j.message.trim()) ? j.message.trim() : ''
    return failed(own || FAILED[code] || knownErrorCopy(code) || GENERIC)
  }
  const icp = (j.icp && typeof j.icp === 'object' ? j.icp : null) as Record<string, unknown> | null
  const summary = text(icp?.summary)
  // Without a written profile (only the page's own title and description came back) there is nothing to fill the form with.
  if (!icp || !summary) return failed('The site was read, but a profile could not be written from it right now, so nothing was filled in. Fill the profile in by hand, or try again later.')
  const next: SiteReadForm = { ...form, summary }
  const sells = text(j.sells)
  if (sells) next.sells = sells
  for (const k of LISTS) {
    const items = Array.isArray(icp[k]) ? (icp[k] as unknown[]).map(text).filter(Boolean) : []
    if (items.length) next[k] = items.join('\n')
  }
  let site = text(j.source) || form.website.trim()
  try { site = new URL(text(j.source)).hostname.replace(/^www\./, '') } catch { /* shown as typed */ }
  return { ok: true, form: next, message: `Filled in from ${site}. Nothing is saved yet: check it, change anything that is wrong, then press Save.` }
}
