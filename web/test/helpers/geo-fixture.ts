// Recorded answers of the OpenStreetMap Nominatim search API (format=jsonv2, addressdetails, namedetails), trimmed to the fields the place
// resolver reads. Tests never reach the network (test/helpers/net-fence.ts): they hand the resolver this fetch, or seed the in-process
// place registry from the same recordings. Cities live HERE, as test data; product code names none.
import { readFileSync } from 'node:fs'
import { resolvePlace, resetPlaceResolver, rememberRows, type ResolveDeps } from '../../lib/geo/resolve-place.ts'
import { forgetPlaces } from '../../lib/geo/place-registry.ts'

export const NOMINATIM_FIXTURE: Record<string, unknown[]> = JSON.parse(readFileSync(new URL('../fixtures/geo/nominatim-search.json', import.meta.url), 'utf8'))
const byQuery = new Map(Object.entries(NOMINATIM_FIXTURE).map(([q, rows]) => [q.toLowerCase(), rows]))

export interface FixtureFetch { fetchImpl: typeof fetch; calls: { url: string; userAgent: string | null; at: number }[] }
// A fetch that answers only the Nominatim search endpoint, from the recordings; a place with no recording answers [] (the service's
// "nothing found"), and `extra` adds or overrides answers for one test.
export function fixtureFetch(extra: Record<string, unknown[]> = {}, now: () => number = Date.now): FixtureFetch {
  const calls: FixtureFetch['calls'] = []
  const more = new Map(Object.entries(extra).map(([q, rows]) => [q.toLowerCase(), rows]))
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    if (url.origin !== 'https://nominatim.openstreetmap.org' || url.pathname !== '/search') throw new Error(`geo fixture: unexpected request ${url.origin}${url.pathname}`)
    const headers = new Headers(init?.headers)
    calls.push({ url: url.toString(), userAgent: headers.get('user-agent'), at: now() })
    const q = (url.searchParams.get('q') ?? '').toLowerCase()
    return new Response(JSON.stringify(more.get(q) ?? byQuery.get(q) ?? []), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { fetchImpl, calls }
}
// No waiting, no file: what a unit test wants from the resolver.
export const fastDeps = (f: FixtureFetch): ResolveDeps => ({ fetchImpl: f.fetchImpl, sleep: async () => {}, store: null })
// Put these places in the registry exactly as a scan does before it reads pages (resolvePlaces), from the recordings.
export async function seedPlaces(places: string[], extra: Record<string, unknown[]> = {}): Promise<void> {
  const f = fixtureFetch(extra)
  for (const p of places) await resolvePlace(p, fastDeps(f))
}
export function resetGeo(): void { resetPlaceResolver(); forgetPlaces() }
// Synchronous seeding from the recordings, for tests of synchronous place code: the registry then holds exactly what a live scan holds
// after it resolved these places (primeRequestPlaces). `seedAllRecorded` seeds every recorded place.
export function seedRecorded(places: string[]): void {
  for (const p of places) {
    const rows = byQuery.get(p.toLowerCase())
    if (!rows) throw new Error(`geo fixture: no recording for ${p}`)
    rememberRows(p, rows)
  }
}
export const seedAllRecorded = (): void => seedRecorded(Object.keys(NOMINATIM_FIXTURE))
