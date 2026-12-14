// The same page is often written two ways: with or without www, a trailing slash or a fragment, and a LinkedIn profile with a
// country host (ca.linkedin.com), a language suffix (/fr) or a tracking query. A source the research cites is the page that
// was returned or read when the two addresses name the same page. Nothing here makes an unseen page seen: an address that
// matches no observed page is returned unchanged and is refused by the checks as before.
const LINKEDIN = /(^|\.)linkedin\.com$/
export function pageIdentity(url: string): string | null {
  let u: URL
  try { u = new URL(url) } catch { return null }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null
  let host = u.hostname.toLowerCase().replace(/^www\./, '')
  let path = u.pathname.replace(/\/+$/, '')
  let query = u.search
  if (LINKEDIN.test(host)) {
    host = 'linkedin.com'
    query = ''
    const profile = /^\/in\/([^/]+)(?:\/[a-z]{2}(?:-[a-z]{2})?)?$/i.exec(path)
    if (profile) path = '/in/' + decodeURIComponent(profile[1]).toLowerCase()
  }
  return host + path + query
}
export function seenUrl<T extends { text?: string | null }>(pages: ReadonlyMap<string, T>, cited: unknown): unknown {
  if (typeof cited !== 'string' || pages.has(cited)) return cited
  const want = pageIdentity(cited)
  if (!want) return cited
  let found: string | null = null
  for (const [key, page] of pages) {
    if (pageIdentity(key) !== want) continue
    if (page.text) return key // a copy that was actually read wins over a search-result entry
    found ??= key
  }
  return found ?? cited
}
