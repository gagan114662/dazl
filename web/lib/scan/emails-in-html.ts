import { stripHtml, visibleHtml } from '../page-markup.ts'

// Email addresses a page shows: the targets of its mailto: links and the addresses printed in its visible text.
//
// This replaces a third-party parser (@crawlee/utils social.parseHandlesFromHtml) that was used for its addresses only. That parser
// builds the whole document tree and walks it for a dozen kinds of handle; on a page with many small elements (a 1.5 MB listing of
// 20,000 rows) it held the process for 36 seconds without yielding, which froze every page and search of the app (2026-12-12 and
// 2026-12-13). Everything here is one pass over the text with bounded patterns, so the time grows with the size of the page and
// nothing else, and the size is capped.
const MAX_CHARS = 2_000_000
const MAX_ADDRESSES = 200
const ADDRESS = /[a-z0-9][a-z0-9._%+-]{0,63}@(?:[a-z0-9](?:[a-z0-9-]{0,62})?\.){1,8}[a-z]{2,24}/gi
const WHOLE = /^[a-z0-9][a-z0-9._%+-]{0,63}@(?:[a-z0-9](?:[a-z0-9-]{0,62})?\.){1,8}[a-z]{2,24}$/i
const ENTITY: Record<string, string> = { '&#64;': '@', '&#x40;': '@', '&commat;': '@', '&#46;': '.', '&#x2e;': '.', '&period;': '.', '&amp;': '&', '&nbsp;': ' ', '&#160;': ' ' }
const entities = (s: string) => s.replace(/&(?:#64|#x40|commat|#46|#x2e|period|amp|nbsp|#160);/gi, m => ENTITY[m.toLowerCase()] ?? m)

export function emailsInHtml(html: unknown): string[] {
  if (typeof html !== 'string' || !html) return []
  const page = visibleHtml(html.length > MAX_CHARS ? html.slice(0, MAX_CHARS) : html)
  const out: string[] = [], seen = new Set<string>()
  const add = (raw: string) => {
    const address = raw.trim().replace(/[.,;:]+$/, '')
    const key = address.toLowerCase()
    if (out.length >= MAX_ADDRESSES || seen.has(key) || !WHOLE.test(address) || /\.(?:png|jpe?g|gif|webp|svg|css|js)$/i.test(address)) return
    seen.add(key); out.push(address)
  }
  for (const m of page.matchAll(/mailto:([^?"'\s<>]{3,254})/gi)) {
    let target = entities(m[1])
    try { target = decodeURIComponent(target) } catch { /* not percent-encoded: as written */ }
    for (const one of target.split(/[,;]/)) add(one)
  }
  const text = entities(stripHtml(page))
  for (const m of text.matchAll(ADDRESS)) add(m[0])
  return out
}
