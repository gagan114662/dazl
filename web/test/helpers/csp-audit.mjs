// #1672: what a Content-Security-Policy lets an HTML document run. Used by test/csp-1672.test.ts on fixtures and by
// test/smoke/csp.smoke.mjs on the pages a production build really serves. Works the same on a report-only policy: what it
// "refuses" there is what a browser would report.
import { createHash } from 'node:crypto'

// 'script-src' -> its source list, from one header value. A directive given twice keeps its first list, as a browser does.
/** @param {string | null | undefined} header @returns {Map<string, string[]>} */
export function parseCsp(header) {
  /** @type {Map<string, string[]>} */
  const out = new Map()
  for (const part of String(header ?? '').split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/)
    if (name && !out.has(name.toLowerCase())) out.set(name.toLowerCase(), sources)
  }
  return out
}

// The sources that decide whether a <script> element may run: script-src-elem, else script-src, else default-src.
/** @param {string | null | undefined} header @returns {string[] | null} */
export function scriptSources(header) {
  const csp = parseCsp(header)
  return csp.get('script-src-elem') ?? csp.get('script-src') ?? csp.get('default-src') ?? null
}

// Every <script> element with no src and an executable type: its attributes and its exact text (what a hash is taken over).
/** @param {string} html @returns {{ nonce: string | null, text: string, sha256: string }[]} */
export function inlineScripts(html) {
  /** @type {{ nonce: string | null, text: string, sha256: string }[]} */
  const out = []
  for (const m of String(html).matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = m[1]
    if (/(?:^|\s)src\s*=/i.test(attrs)) continue
    const type = /(?:^|\s)type\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase()
    if (type && !['module', 'text/javascript', 'application/javascript', 'importmap'].includes(type)) continue // data blocks never run
    out.push({ nonce: /(?:^|\s)nonce\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? null, text: m[2], sha256: createHash('sha256').update(m[2]).digest('base64') })
  }
  return out
}

// The inline scripts this policy would refuse: no matching nonce and no matching hash. Under a policy that still has
// 'unsafe-inline' and neither a nonce nor a hash, every inline script runs, so none is returned (allowsAnyInline says so).
/** @param {string} html @param {string | null | undefined} header @returns {{ nonce: string | null, text: string, sha256: string }[]} */
export function refusedInlineScripts(html, header) {
  const sources = scriptSources(header)
  if (!sources) return []
  if (allowsAnyInline(header)) return []
  const nonces = new Set(sources.map(s => /^'nonce-(.+)'$/.exec(s)?.[1]).filter(Boolean))
  const hashes = new Set(sources.map(s => /^'sha256-(.+)'$/.exec(s)?.[1]).filter(Boolean))
  return inlineScripts(html).filter(s => !(s.nonce && nonces.has(s.nonce)) && !hashes.has(s.sha256))
}

// A browser ignores 'unsafe-inline' as soon as the list has a nonce or a hash.
/** @param {string | null | undefined} header @returns {boolean} */
export function allowsAnyInline(header) {
  const sources = scriptSources(header) ?? []
  return sources.includes("'unsafe-inline'") && !sources.some(s => /^'(?:nonce|sha(?:256|384|512))-/.test(s))
}
