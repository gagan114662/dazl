// The two tools every company agent of one search works with, shared between them: search and read. The free search service
// is the scarce resource (it is refused by its sources when asked too fast), so within one search
//   - a question is asked once: the same query from a second agent, at the same moment or later, gets the first one's answer;
//   - a page is read once, whichever agent asks, through the whole reader chain the caller supplies;
//   - requests to the search service are spaced and bounded as the settings say.
// Nothing here knows what is being looked for. It only runs the tools, remembers their answers and counts.
import type { SeenPage } from '../../discover/agent.ts'
import { TIME_RANGE_DAYS, type CompanyAgentConfig, type TimeRange } from './config.ts'

export interface SearchHit { url: string; title: string; snippet: string; date?: string | null }
/** A page as the agents hold it: what every check already reads (SeenPage), plus what the fetcher read in the page's own
 *  markup (its one publication day, its typed data blocks), kept so a day the page declares can be checked without a second fetch. */
export type AgentPage = SeenPage & { published?: string | null; structured?: string[] }

export interface ToolDeps {
  /** Asks the free search service. maxAgeDays is passed only when the service is known to take it. */
  search: (queries: string[], maxAgeDays: number | undefined, signal?: AbortSignal) => Promise<Record<string, SearchHit[]>>
  /** Reads one public page through every reader there is; null when none could. */
  read: (url: string, signal?: AbortSignal) => Promise<AgentPage | null>
}
export interface SearchAnswer { query: string; hits: SearchHit[]; shared: boolean; limited_to_days: number | null; failed: boolean }
export interface ToolStats { queries_asked: number; queries_shared: number; search_requests: number; searches_failed: number; pages_asked: number; pages_shared: number; pages_read: number; pages_unreadable: number }
export interface SharedTools {
  search(queries: string[], range: TimeRange | null, signal?: AbortSignal): Promise<SearchAnswer[]>
  read(url: string, signal?: AbortSignal): Promise<{ page: AgentPage | null; shared: boolean; waited_out: boolean }>
  stats(): ToolStats
}

/** An address a tool may be given: a web page with no credentials in it, not this machine and not a private network. (The
 *  readers themselves refuse private addresses again, after looking the name up.) */
export function webAddress(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const u = new URL(value)
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password && !/^(?:localhost|127\.|0\.|10\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[)/i.test(u.hostname) && !u.hostname.endsWith('.local')
  } catch { return false }
}
/** One page, however its address is written: without the fragment, a trailing slash or "www.". */
export function pageKey(raw: string): string {
  try {
    const u = new URL(raw)
    return `${u.protocol}//${u.hostname.toLowerCase().replace(/^www\./, '')}${u.port ? ':' + u.port : ''}${u.pathname.replace(/\/+$/, '')}${u.search}`
  } catch { return raw.trim() }
}
/** One question, however it is spaced or cased. */
export const queryKey = (query: string): string => query.toLowerCase().split(/\s+/).filter(Boolean).join(' ')

// At most `max` pieces of work at once, their starts at least `gapMs` apart, in the order asked.
function gate(max: number, gapMs: number) {
  let active = 0, last = -Infinity
  const waiting: Array<() => void> = []
  const pump = () => {
    if (!waiting.length || active >= max) return
    const wait = last + gapMs - Date.now()
    if (wait > 0) { setTimeout(pump, wait); return }
    active++
    last = Date.now()
    waiting.shift()!()
    pump()
  }
  return async <T>(work: () => Promise<T>): Promise<T> => {
    await new Promise<void>(resolve => { waiting.push(resolve); pump() })
    try { return await work() } finally { active--; pump() }
  }
}
// The shared work goes on for whoever else is waiting for it; this caller alone stops waiting when its signal says so.
function until<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new Error('aborted'))
    if (signal.aborted) { stop(); return }
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

export function sharedTools(cfg: Pick<CompanyAgentConfig, 'searchesAtOnce' | 'queriesPerRequest' | 'searchGapMs' | 'readsAtOnce' | 'readWaitMs' | 'searchTakesAge'>, deps: ToolDeps): SharedTools {
  const stats: ToolStats = { queries_asked: 0, queries_shared: 0, search_requests: 0, searches_failed: 0, pages_asked: 0, pages_shared: 0, pages_read: 0, pages_unreadable: 0 }
  const asked = new Map<string, Promise<SearchHit[]>>(), pages = new Map<string, Promise<AgentPage | null>>()
  const searchGate = gate(cfg.searchesAtOnce, cfg.searchGapMs), readGate = gate(cfg.readsAtOnce, 0)
  const clean = (rows: unknown): SearchHit[] => (Array.isArray(rows) ? rows : []).flatMap(row => {
    if (!row || typeof row !== 'object') return []
    const r = row as Record<string, unknown>
    if (typeof r.url !== 'string' || !/^https?:\/\//i.test(r.url)) return []
    return [{ url: r.url, title: typeof r.title === 'string' ? r.title : '', snippet: typeof r.snippet === 'string' ? r.snippet : '', ...(typeof r.date === 'string' && r.date ? { date: r.date } : {}) }]
  })

  return {
    async search(queries, range, signal) {
      const days = range && cfg.searchTakesAge ? TIME_RANGE_DAYS[range] : null
      const key = (q: string) => (days ? `${days}d|` : '') + queryKey(q)
      const wanted = [...new Map(queries.map(q => q.trim()).filter(Boolean).map(q => [key(q), q])).entries()]
      const fresh = wanted.filter(([k]) => !asked.has(k))
      stats.queries_asked += wanted.length
      stats.queries_shared += wanted.length - fresh.length
      for (let i = 0; i < fresh.length; i += cfg.queriesPerRequest) {
        const batch = fresh.slice(i, i + cfg.queriesPerRequest)
        // Not tied to the asking agent's own time: another agent may be waiting for the same answer.
        const request = searchGate(async () => { stats.search_requests++; return deps.search(batch.map(([, q]) => q), days ?? undefined) })
        for (const [k, q] of batch) {
          const one = request.then(data => clean(data[q]))
          asked.set(k, one)
          // An answer that never came is not an answer: the question may be asked again.
          one.catch(() => { if (asked.get(k) === one) asked.delete(k); stats.searches_failed++ })
        }
      }
      const isFresh = new Set(fresh.map(([k]) => k))
      return Promise.all(wanted.map(async ([k, q]): Promise<SearchAnswer> => {
        const base = { query: q, shared: !isFresh.has(k), limited_to_days: days }
        try { return { ...base, hits: await until(asked.get(k)!, signal), failed: false } }
        catch (error) { if (signal?.aborted) throw error; return { ...base, hits: [], failed: true } }
      }))
    },
    async read(url, signal) {
      const key = pageKey(url)
      stats.pages_asked++
      const shared = pages.has(key)
      if (shared) stats.pages_shared++
      else pages.set(key, readGate(() => deps.read(url)).then(page => { if (page?.text) stats.pages_read++; else stats.pages_unreadable++; return page?.text ? page : null }, () => { stats.pages_unreadable++; return null }))
      // A slow page does not hold the agent: after the wait it carries on, and the page is there for whoever asks later.
      let timer: ReturnType<typeof setTimeout> | null = null
      const gaveUp = new Promise<'late'>(resolve => { timer = setTimeout(() => resolve('late'), cfg.readWaitMs) })
      try {
        const page = await until(Promise.race([pages.get(key)!, gaveUp]), signal)
        return page === 'late' ? { page: null, shared, waited_out: true } : { page, shared, waited_out: false }
      } finally { if (timer) clearTimeout(timer) }
    },
    stats: () => ({ ...stats }),
  }
}
