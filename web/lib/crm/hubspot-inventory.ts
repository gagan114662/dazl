const HUBSPOT_ORIGIN = 'https://api.hubapi.com'
const PAGE_SIZE = 100
const MAX_PAGES = 25
const TIMEOUT_MS = 10_000

type InventoryCount = { state: 'counted'; count: number } | { state: 'no_access' | 'unavailable' | 'too_large' }
export type HubSpotInventory = Record<'contacts' | 'companies' | 'deals' | 'owners', InventoryCount>

type CollectionPage = { results?: unknown; paging?: { next?: { after?: unknown } } }

// This is a read of active records. Send no properties or record contents to the caller and never follow paging links.
async function countCollection(path: string, key: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<InventoryCount> {
  const url = new URL(path, HUBSPOT_ORIGIN)
  url.searchParams.set('limit', String(PAGE_SIZE))
  url.searchParams.set('archived', 'false')
  if (path.startsWith('/crm/v3/objects/')) url.searchParams.set('properties', 'hs_object_id')
  const cursors = new Set<string>()
  let count = 0
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      signal.throwIfAborted()
      const response = await fetchImpl(url.href, {
        method: 'GET', headers: { Authorization: `Bearer ${key}` },
        signal, redirect: 'error', cache: 'no-store',
      })
      if (response.status === 401 || response.status === 403) return { state: 'no_access' }
      if (!response.ok) return { state: 'unavailable' }
      const data = await response.json() as CollectionPage | null
      if (!Array.isArray(data?.results) || data.results.length > PAGE_SIZE) return { state: 'unavailable' }
      count += data.results.length
      if (data.paging?.next === undefined) return { state: 'counted', count }
      const after = data.paging.next?.after
      if (typeof after !== 'string' || !after || after.length > 512 || cursors.has(after)) return { state: 'unavailable' }
      cursors.add(after)
      url.searchParams.set('after', after)
    }
    return { state: 'too_large' }
  } catch {
    return { state: 'unavailable' }
  }
}

export async function readHubSpotInventory(key: string, fetchImpl = fetch, requestSignal?: AbortSignal): Promise<HubSpotInventory> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const signal = requestSignal ? AbortSignal.any([timeout, requestSignal]) : timeout
  const [contacts, companies, deals, owners] = await Promise.all([
    countCollection('/crm/v3/objects/contacts', key, fetchImpl, signal),
    countCollection('/crm/v3/objects/companies', key, fetchImpl, signal),
    countCollection('/crm/v3/objects/deals', key, fetchImpl, signal),
    countCollection('/crm/v3/owners', key, fetchImpl, signal),
  ])
  return { contacts, companies, deals, owners }
}
