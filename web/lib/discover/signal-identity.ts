// A repeat can distinguish two signals only when both the person and the source are known.
export function signalIdentity(person: string | null | undefined, sourceUrl: string | null | undefined): string | null {
  const name = (person ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase('en-US')
  if (!name || !sourceUrl) return null
  try {
    const url = new URL(sourceUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    url.hash = ''
    return JSON.stringify([name, url.href])
  } catch {
    return null
  }
}
