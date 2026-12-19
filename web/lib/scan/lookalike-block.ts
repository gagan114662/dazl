// The lookalike block a scan profile carries (#386; built by lib/scan/lookalike-discovery.ts). Kept free of imports so
// lib/scan/icp.ts - which client bundles reach through run-budget - can validate it without pulling in server modules.

// Supplied accounts all travel with the scan profile (as short hashed keys) so the run can exclude them; the profile has
// a hard size budget (icp.ts ICP_JSON_BUDGET), so the import is capped and an oversized one is refused whole.
export const MAX_EXAMPLES = 100
export const MIN_POSITIVES = 5, MIN_NEGATIVES = 5, MIN_SUPPORT = 2, MIN_LIFT = 2, MAX_FEATURES = 12
export const slug = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()

// Compact persisted shape inside scan_jobs.icp (no schema change; same pattern as the #379 research block):
//   f: discriminators {d: i|s|l|k, t: value, n: support, x: lift}, p/q: positives/negatives, h: held-out numbers,
//   k: supplied-account keys by kind (c customer/won, x competitor, n negative), each a run of 5-char hashes;
//      o (#856): the name keys of the customers supplied WITHOUT a website. Absent on a profile stored before it existed.
export interface LookalikeBlock { exclusionsOnly?: true; v: 1; f: { d: 'i' | 's' | 'l' | 'k'; t: string; display?: string; n: number; x: number }[]; p: number; q: number; h: { p: number; b: number; n: number }; k: { c: string; x: string; n: string; o?: string } }
const KEYRUN = /^(?:[0-9a-z]{5})*$/
// Validates anything that claims to be a persisted lookalike block. Returns undefined for an absent block and null for
// a present but malformed one: the caller refuses the whole profile then (a scan must never run without the exclusions
// its profile claims). A block whose held-out check does not beat chance is malformed by definition.
export function normalizeLookalike(raw: unknown): LookalikeBlock | null | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const int = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max
  const num = (v: unknown, min: number, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max
  if (r.v !== 1 || !int(r.p, MIN_POSITIVES, MAX_EXAMPLES) || !int(r.q, MIN_NEGATIVES, MAX_EXAMPLES)) return null
  const exclusionsOnly = r.exclusionsOnly === true
  if (!Array.isArray(r.f) || (exclusionsOnly ? r.f.length !== 0 : r.f.length === 0) || r.f.length > MAX_FEATURES) return null
  const f: LookalikeBlock['f'] = []
  for (const x of r.f as Record<string, unknown>[]) {
    const t = typeof x?.t === 'string' ? x.t : ''
    if (!x || typeof x.d !== 'string' || !['i', 's', 'l', 'k'].includes(x.d) || !t || t.length > 100 || slug(t) !== t || !int(x.n, MIN_SUPPORT, r.p as number) || !num(x.x, MIN_LIFT, 1e6)) return null
    // Older profiles only stored t, the key. A supplied label must describe the very same feature.
    const display = x.display
    if (display !== undefined && (typeof display !== 'string' || display.length > 100 || slug(display) !== t || /[\u0000-\u001f\u007f]/.test(display))) return null
    f.push({ d: x.d as LookalikeBlock['f'][number]['d'], t, ...(display ? { display } : {}), n: x.n as number, x: x.x as number })
  }
  const h = r.h as Record<string, unknown> | null
  if (!h || !num(h.p, 0, 1) || !num(h.b, 0, 1) || !int(h.n, 4, MAX_EXAMPLES) || !((h.p as number) > (h.b as number))) return null
  const k = r.k as Record<string, unknown> | null
  const run = (v: unknown) => typeof v === 'string' && KEYRUN.test(v) && v.length <= MAX_EXAMPLES * 2 * 5
  if (!k || !run(k.c) || !run(k.x) || !run(k.n) || (k.c as string).length === 0 || (k.o !== undefined && !run(k.o))) return null
  return { ...(exclusionsOnly ? { exclusionsOnly: true as const } : {}), v: 1, f, p: r.p as number, q: r.q as number, h: { p: h.p as number, b: h.b as number, n: h.n as number }, k: { c: k.c as string, x: k.x as string, n: k.n as string, ...(k.o !== undefined ? { o: k.o as string } : {}) } }
}

// The block a scan job's stored profile carries: null when it has none (or the profile is not JSON - the runner re-infers
// such a profile, which then carries no block), 'unreadable' when one is present but malformed.
export function lookalikeOf(job: { icp?: string | null }): LookalikeBlock | 'unreadable' | null {
  let raw: unknown
  try { raw = job.icp ? JSON.parse(job.icp) : null } catch { return null }
  const la = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).lookalike : undefined
  if (la === undefined || la === null) return null
  return normalizeLookalike(la) ?? 'unreadable'
}

// #856: the customer keys a stored profile carries, read on their own. Outreach must keep holding a workspace's customers
// when another part of the profile is damaged, so only the key runs themselves have to be valid here. `o` is null when the
// profile does not say which customers came without a website (an older profile, or a damaged list of them).
export interface CustomerKeys { c: string; o: string | null }
export function customerKeysOf(icp: string | null | undefined): CustomerKeys | null {
  let raw: unknown
  try { raw = icp ? JSON.parse(icp) : null } catch { return null }
  const la = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).lookalike : null
  const k = la && typeof la === 'object' ? (la as Record<string, unknown>).k : null
  if (!k || typeof k !== 'object') return null
  const run = (v: unknown): v is string => typeof v === 'string' && KEYRUN.test(v) && v.length <= MAX_EXAMPLES * 2 * 5
  const { c, o } = k as Record<string, unknown>
  return run(c) && c.length > 0 ? { c, o: run(o) ? o : null } : null
}

// #756. A trait can be useful for comparison without describing most customers.
// Only a strict majority can set the size or location of the whole search.
// Keep the query deterministic so the scan route recognises a proposal separately
// from a new search that happens to carry an older customer's profile.
export function lookalikeTarget(block: LookalikeBlock) {
  const by = (d: LookalikeBlock['f'][number]['d']) => block.f
    .filter(x => x.d === d && ((d !== 'l' && d !== 's') || x.n * 2 > block.p))
    .map(x => x.display ?? x.t)
  const industries = by('i').slice(0, 3), sizes = by('s').slice(0, 2), where = by('l').slice(0, 3)
  // A minority location may also appear in free-text descriptions. Don't
  // reintroduce the same place as a keyword in the search request.
  const minority = new Set(block.f.filter(x => (x.d === 'l' || x.d === 's') && x.n * 2 <= block.p).flatMap(x => x.t.split(' ')))
  const keywords = by('k').filter(k => !minority.has(slug(k))).slice(0, 4)
  const what = industries.length ? industries.join(' or ').toLowerCase() : 'companies'
  const query = [what, where.length ? 'in ' + where.join(' or ') : '', sizes.length ? 'with ' + sizes.join(' or ') + ' employees' : '',
    keywords.length ? '- ' + keywords.join(', ') : ''].filter(Boolean).join(' ').slice(0, 579).trimEnd() + ', like our customers'
  const traits = [...industries, ...sizes.map(s => s + ' employees'), ...where, ...keywords].join(', ')
  const summary = traits ? ('Companies resembling our supplied customers (' + traits + ')').slice(0, 300) : 'Companies resembling our supplied customers'
  return { summary, industries, sizes, where, query }
}
