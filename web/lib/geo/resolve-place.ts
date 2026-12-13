// ONE place resolver for the whole product: free text ("Pune", "Oakville, Ontario", "London", "Dubai Marina") -> city, region, country,
// ISO codes, coordinates, bounding box and display name, for any place on earth. Source: the free OpenStreetMap Nominatim search API
// (no key, no paid service). No city, region or country is named in this file.
//   politeness  an identifying User-Agent; at most one request per second for the whole process (lib/geo/nominatim-gate.ts)
//   caches      in process (bounded, most recently used kept), plus a small JSON file beside the app's database so a restart or a
//               second worker does not ask again. A database table was left out on purpose: the answers are public, re-creatable and
//               identical for every tenant, and a table would mean a migration on both engines for a cache that is safe to lose.
//   fail-soft   a timeout, an HTTP error, a malformed body or a cancelled caller answers null; callers keep working with what the
//               request's own words say. A failure is never remembered as an answer and rests a minute before it is tried again.
//   ambiguity   the other places the map offered come back as `candidates`; namesakes() / sameNameRule() (lib/geo/place-registry.ts)
//               apply the one shared-name rule: same name, different region is a mismatch unless the stated region / country agrees.
// Every answer is also put in the in-process registry, where synchronous code reads it (knownPlace).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { admitNominatim, nominatimQueueDepth, resetNominatimGate } from './nominatim-gate.ts'
import { foldPlace, rememberPlace, type PlaceKind, type PlaceResolution, type ResolvedPlace } from './place-registry.ts'

export const PLACE_RESOLVER_UA = 'dazl-place-resolver/1.0 (+https://dazl.ai/bot)'
const ENDPOINT = 'https://nominatim.openstreetmap.org/search'
const TIMEOUT_MS = 8_000
const MAX_BODY = 1_000_000
const MAX_QUERY = 120
const MAX_MEMORY = 1_000
const MAX_SAVED = 5_000
const MAX_QUEUE = 20
const FOUND_TTL_MS = 180 * 86_400_000     // a city does not move
const NOT_FOUND_TTL_MS = 7 * 86_400_000   // the map may learn the place later
const RETRY_FAILED_AFTER_MS = 60_000

type Saved = { at: number; r: PlaceResolution | null }
export interface PlaceStore { read(): Record<string, Saved>; write(key: string, value: Saved): void }
export interface ResolveDeps {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  timeoutMs?: number
  retryFailedAfterMs?: number
  store?: PlaceStore | null   // null: in-process only. Omitted: the file beside the app's database.
}

// ---- the saved answers: one small JSON file, rewritten whole (temp file, then rename) ----
export function filePlaceStore(path: string): PlaceStore {
  const read = (): Record<string, Saved> => {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
      const out: Record<string, Saved> = {}
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        const s = v as Partial<Saved> | null
        if (s && typeof s.at === 'number' && (s.r === null || isResolution(s.r))) out[k] = { at: s.at, r: s.r ?? null }
      }
      return out
    } catch { return {} }   // no file yet, or a broken one: start again
  }
  return {
    read,
    write(key, value) {
      try {
        const all = read()   // another worker may have written since: merge, never clobber
        delete all[key]; all[key] = value
        const keys = Object.keys(all)
        for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SAVED))) delete all[k]
        mkdirSync(dirname(path), { recursive: true })
        const tmp = `${path}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify(all))
        renameSync(tmp, path)
      } catch { /* a cache that cannot be written is only slower */ }
    },
  }
}
const stores = new Map<string, PlaceStore>()
function defaultStore(): PlaceStore | null {
  const path = process.env.DAZL_GEO_CACHE_PATH?.trim() || (process.env.DB_PATH?.trim() ? join(dirname(process.env.DB_PATH.trim()), 'geo-places.json') : '')
  if (!path) return null
  let s = stores.get(path)
  if (!s) { s = filePlaceStore(path); stores.set(path, s) }
  return s
}

// ---- reading the service's answer ----
const KIND: Record<string, PlaceKind> = {
  country: 'country',
  state: 'region', province: 'region', region: 'region', state_district: 'region', county: 'region',
  city: 'city', town: 'city', village: 'city', municipality: 'city', hamlet: 'city',
  city_district: 'district', district: 'district', borough: 'district', suburb: 'district', quarter: 'district', neighbourhood: 'district',
  island: 'other', archipelago: 'other',
}
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const ALIAS_KEYS = ['name', 'name:en', 'alt_name', 'alt_name:en', 'old_name', 'old_name:en', 'short_name', 'short_name:en', 'int_name', 'official_name', 'official_name:en', 'loc_name']
function placeOfRow(row: unknown): ResolvedPlace | null {
  if (!row || typeof row !== 'object') return null
  const r = row as Record<string, unknown>
  const type = str(r.addresstype), kind = type ? KIND[type] : undefined
  const name = str(r.name), lat = Number(r.lat), lon = Number(r.lon)
  if (!kind || !type || !name || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null   // a shop, a street, a building; or a row without the basics
  const a = (r.address && typeof r.address === 'object' ? r.address : {}) as Record<string, unknown>
  const box = Array.isArray(r.boundingbox) ? r.boundingbox.map(Number) : []
  const bbox = box.length === 4 && box.every(Number.isFinite) && box[0] <= box[1] && box[2] <= box[3] ? (box as [number, number, number, number]) : null
  const nd = (r.namedetails && typeof r.namedetails === 'object' ? r.namedetails : {}) as Record<string, unknown>
  const aliases = [...new Set(ALIAS_KEYS.flatMap(k => (str(nd[k]) ?? '').split(';')).map(foldPlace).filter(x => x && x !== foldPlace(name)))].slice(0, 12)
  const city = kind === 'city' ? str(a[type]) ?? name : kind === 'district' ? str(a.city) ?? str(a.town) ?? str(a.village) ?? str(a.municipality) : null
  const region = kind === 'country' ? null : str(a.state) ?? str(a.province) ?? str(a.region) ?? str(a.state_district) ?? (kind === 'region' ? name : null)
  const code = kind === 'country' ? null : str(a['ISO3166-2-lvl4']) ?? str(a['ISO3166-2-lvl3']) ?? str(a['ISO3166-2-lvl5']) ?? str(a['ISO3166-2-lvl6'])
  const cc = str(a.country_code)
  return {
    name, city, region, region_code: code ? code.toUpperCase() : null, country: str(a.country), country_code: cc && /^[a-z]{2}$/i.test(cc) ? cc.toUpperCase() : null,
    lat, lon, bbox, display: str(r.display_name) ?? name, kind, aliases,
  }
}
const spot = (p: ResolvedPlace): string => `${foldPlace(p.name)}|${p.region_code ?? foldPlace(p.region ?? '')}|${p.country_code ?? ''}`
const RANK: Record<PlaceKind, number> = { city: 0, region: 1, country: 1, district: 2, other: 3 }
function resolutionOf(query: string, rows: unknown[]): PlaceResolution | null {
  // The map lists one place several times (the city, its boundary, its central district): one entry per name + region + country,
  // read as the most city-like of them.
  const groups = new Map<string, ResolvedPlace>()
  for (const row of rows) {
    const p = placeOfRow(row); if (!p) continue
    const k = spot(p), had = groups.get(k)
    if (!had) groups.set(k, p)
    else if (RANK[p.kind] < RANK[had.kind]) groups.set(k, { ...p, aliases: [...new Set([...p.aliases, ...had.aliases])] })
    else had.aliases = [...new Set([...had.aliases, ...p.aliases])]
  }
  const [first, ...rest] = [...groups.values()]   // the service orders by importance: the first is the best reading
  if (!first) return null
  // What the user wrote before any comma is a name of the place it resolved to ("London" for the map's "Greater London").
  const asked = foldPlace(query.split(',')[0])
  const place = asked && asked !== foldPlace(first.name) && !first.aliases.includes(asked) ? { ...first, aliases: [asked, ...first.aliases] } : first
  return { query, place, candidates: rest }
}
const isPlace = (p: unknown): p is ResolvedPlace => !!p && typeof p === 'object' && typeof (p as ResolvedPlace).name === 'string' && typeof (p as ResolvedPlace).lat === 'number' &&
  typeof (p as ResolvedPlace).lon === 'number' && typeof (p as ResolvedPlace).kind === 'string' && Array.isArray((p as ResolvedPlace).aliases)
const isResolution = (r: unknown): r is PlaceResolution => !!r && typeof r === 'object' && typeof (r as PlaceResolution).query === 'string' && isPlace((r as PlaceResolution).place) &&
  Array.isArray((r as PlaceResolution).candidates) && (r as PlaceResolution).candidates.every(isPlace)

// ---- in-process state ----
const memory = new Map<string, Saved>()                                // answers, newest last
const pending = new Map<string, Promise<PlaceResolution | null>>()     // one request per place, however many callers
const failedAt = new Map<string, number>()                             // a failed lookup rests before it is tried again
const loaded = new Set<PlaceStore>()

const fresh = (s: Saved, now: number): boolean => now - s.at < (s.r ? FOUND_TTL_MS : NOT_FOUND_TTL_MS)
function keep(key: string, s: Saved): void {
  memory.delete(key); memory.set(key, s)
  if (memory.size > MAX_MEMORY) memory.delete(memory.keys().next().value!)
  if (s.r) rememberPlace(s.r)
}
// The saved answers are read once per process and store, and every still-fresh one becomes readable synchronously (knownPlace).
function loadSaved(store: PlaceStore | null, now: number): void {
  if (!store || loaded.has(store)) return
  loaded.add(store)
  for (const [k, s] of Object.entries(store.read())) if (fresh(s, now) && !memory.has(k)) keep(k, s)
}
export function loadSavedPlaces(deps: Pick<ResolveDeps, 'store' | 'now'> = {}): void {
  loadSaved(deps.store === undefined ? defaultStore() : deps.store, (deps.now ?? Date.now)())
}

// The text must look like a place name: some letters, one line, not a URL, not longer than a place name gets.
function queryOf(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const q = text.replace(/[ \t]+/g, ' ').trim()
  if (!q || q.length > MAX_QUERY || /[\n\r]|:\/\/|[<>{}@]/.test(q) || !/\p{L}{2}/u.test(q)) return null
  return q
}
// Lookups are on unless switched off by name (DAZL_PLACE_RESOLVER=0: answers come from the caches only). A caller that hands in its own
// fetch (a test with recorded answers) is always served.
const lookupsOn = (deps: ResolveDeps): boolean => !!deps.fetchImpl || process.env.DAZL_PLACE_RESOLVER !== '0'

async function ask(q: string, deps: ResolveDeps): Promise<{ ok: true; r: PlaceResolution | null } | { ok: false }> {
  if (nominatimQueueDepth() >= MAX_QUEUE) return { ok: false }   // too many waiting: answer "unknown" now rather than hold a scan
  if (!(await admitNominatim(deps))) return { ok: false }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), deps.timeoutMs ?? TIMEOUT_MS)
  const onAbort = () => ctrl.abort()
  deps.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const url = `${ENDPOINT}?format=jsonv2&addressdetails=1&namedetails=1&limit=8&accept-language=en&q=${encodeURIComponent(q)}`
    const res = await (deps.fetchImpl ?? fetch)(url, { headers: { 'user-agent': PLACE_RESOLVER_UA, accept: 'application/json' }, signal: ctrl.signal })
    if (!res.ok) return { ok: false }
    const text = await res.text()
    if (text.length > MAX_BODY) return { ok: false }
    const rows = JSON.parse(text) as unknown
    if (!Array.isArray(rows)) return { ok: false }   // the service answers a list; an error object is a failure, not "nothing found"
    return { ok: true, r: resolutionOf(q, rows) }
  } catch { return { ok: false } } finally {
    clearTimeout(timer)
    deps.signal?.removeEventListener('abort', onAbort)
  }
}

// null: no such place, or the lookup could not be completed. Never throws.
export async function resolvePlace(text: string, deps: ResolveDeps = {}): Promise<PlaceResolution | null> {
  try {
    const q = queryOf(text); if (!q) return null
    const key = foldPlace(q); if (!key) return null
    const now = deps.now ?? Date.now
    const store = deps.store === undefined ? defaultStore() : deps.store
    loadSaved(store, now())
    const hit = memory.get(key)
    if (hit && fresh(hit, now())) { keep(key, hit); return hit.r }
    if (deps.signal?.aborted || !lookupsOn(deps)) return null
    const rested = failedAt.get(key)
    if (rested !== undefined && now() - rested < (deps.retryFailedAfterMs ?? RETRY_FAILED_AFTER_MS)) return null
    let p = pending.get(key)
    if (!p) {
      p = (async () => {
        const got = await ask(q, deps)
        if (!got.ok) { failedAt.set(key, now()); if (failedAt.size > MAX_MEMORY) failedAt.delete(failedAt.keys().next().value!); return null }
        failedAt.delete(key)
        const saved: Saved = { at: now(), r: got.r }
        keep(key, saved)
        store?.write(key, saved)
        return got.r
      })().finally(() => { pending.delete(key) })
      pending.set(key, p)
    }
    return await p
  } catch { return null }
}
// Several places, in order (null where one did not resolve). Duplicates are asked once; one failure never loses the others.
export async function resolvePlaces(texts: readonly unknown[], deps: ResolveDeps = {}): Promise<(PlaceResolution | null)[]> {
  const out: (PlaceResolution | null)[] = []
  for (const t of texts) out.push(typeof t === 'string' ? await resolvePlace(t, deps) : null)
  return out
}
// test-only: forget everything this process learned (the registry is cleared separately: forgetPlaces)
export function resetPlaceResolver(): void { memory.clear(); pending.clear(); failedAt.clear(); loaded.clear(); stores.clear(); resetNominatimGate() }
