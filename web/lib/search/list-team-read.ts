// #2550: the team read (team-read.ts) of a search's company list, up to its first LIST_READ_MOST companies with a website of their
// own, with each company's people shown in the search as soon as its answer is checked. The search host reads the websites
// (ops/list_pages.py, through ops/company_pages.py) and sends each company's pages as they are read; the small model reads them a
// few companies to a question; every name and address is checked here against those pages; the checked people go back to the
// search host, which shows them beside their company in the list (company-list.tsx) and keeps them for the contact crawler.
import { htmlToText } from '../scan/fetch-page.ts'
import { searchHost } from './company-base.ts'
import { readTeams, type TeamAsk, type TeamCompany, type TeamRead } from './team-read.ts'

export const LIST_READ_MOST = 1000
// Questions asked at once. The gateway answers eight at a time for every search, and this search's own research asks there too.
const TOGETHER = 6
// The longest a list's read may take, and what it leaves of the search's own time for the search to finish in.
const LONGEST_MS = 15 * 60_000
const LEAVES_MS = 60_000

export interface ListRead { sites: number; read: number; with_person: number; with_email: number; not_saved: number; stopped: string | null; ms: number }

const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

// One company as the search host sent it, with the text of each page as the search's page reader gives it (mail links beside
// their labels, Cloudflare-protected addresses shown, line breaks kept).
export function listedSite(line: unknown): TeamCompany & { status: string } | null {
  const row = object(line), id = typeof row.company_id === 'string' ? row.company_id : null
  if (!id || typeof row.name !== 'string') return null
  const pages = (Array.isArray(row.pages) ? row.pages : []).map(object).flatMap(page => {
    if (typeof page.url !== 'string' || typeof page.html !== 'string') return []
    const text = htmlToText(page.html, true).lined ?? ''
    return text ? [{ url: page.url, text, ...(typeof page.kind === 'string' ? { kind: page.kind } : {}) }] : []
  })
  return { id, name: row.name, website: typeof row.website === 'string' ? row.website : null, pages, status: typeof row.status === 'string' ? row.status : 'unknown' }
}

// The lines of an NDJSON answer as they arrive. A line is parsed only once it is whole.
async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder()
  let held = ''
  for await (const chunk of body) {
    held += decoder.decode(chunk, { stream: true })
    let end: number
    while ((end = held.indexOf('\n')) >= 0) {
      const line = held.slice(0, end).trim()
      held = held.slice(end + 1)
      if (line) yield JSON.parse(line)
    }
  }
  if (held.trim()) yield JSON.parse(held)
}

const authorized = () => {
  const token = process.env.DAZL_HERMES_GATEWAY_TOKEN
  if (!token) throw new Error('gateway_auth_missing')
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
}

/** Reads a list's companies' team pages and sends the checked people back to the search host. Never throws for one company: a
 *  failed question or a row the host did not keep is counted. It stops, saying why, when `ask` throws something `goOn` refuses
 *  (a refused budget or an unknown charge), when the search is stopped, or after LONGEST_MS. */
export async function readListTeams(listId: string, ask: TeamAsk, o: { goOn: (error: unknown) => boolean; signal?: AbortSignal; within?: number; most?: number; fetch?: typeof fetch; jobId?: string; together?: number }): Promise<ListRead> {
  const began = Date.now(), get = o.fetch ?? fetch
  const done: ListRead = { sites: 0, read: 0, with_person: 0, with_email: 0, not_saved: 0, stopped: null, ms: 0 }
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(0, Math.min(LONGEST_MS, (o.within ?? Infinity) - LEAVES_MS))), ...(o.signal ? [o.signal] : [])])
  const save = async (rows: TeamRead[], companies: Map<string, string | null>) => {
    done.read += rows.length
    done.with_person += rows.filter(r => r.people.length).length
    done.with_email += rows.filter(r => r.emails.length).length
    try {
      const answer = await get(`${searchHost()}/companies/${listId}/people`, {
        method: 'POST', headers: authorized(), signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ rows: rows.map(r => ({ company_id: r.company_id, website: companies.get(r.company_id) ?? null, people: r.people, emails: r.emails })) }),
      })
      const kept = Number(object(answer.ok ? await answer.json() : null).kept ?? 0)
      done.not_saved += rows.length - kept
    } catch { done.not_saved += rows.length }
  }
  try {
    const answer = await get(`${searchHost()}/companies/${listId}/pages`, { method: 'POST', headers: authorized(), body: JSON.stringify({ most: o.most ?? LIST_READ_MOST }), signal })
    if (!answer.ok || !answer.body) { done.stopped = `host_${answer.status}`; return done }
    const websites = new Map<string, string | null>()
    async function* sites(): AsyncGenerator<TeamCompany> {
      for await (const line of lines(answer.body!)) {
        if (object(line).done === true) return
        const site = listedSite(line)
        if (!site) continue
        done.sites++
        websites.set(site.id, site.website)
        yield site
      }
    }
    await readTeams(sites(), ask, {
      together: o.together ?? TOGETHER, signal,
      onError: error => o.goOn(error), onRead: rows => save(rows, websites),
    })
  } catch (error) {
    done.stopped = signal.aborted ? (o.signal?.aborted ? 'search_stopped' : 'took_too_long') : error instanceof Error && /^[a-z_]{1,60}$/.test(error.message) ? error.message : 'failed'
  } finally {
    stop.abort()
    done.ms = Date.now() - began
    console.info(JSON.stringify({ type: 'company_list_team_read', job_id: o.jobId, ...done }))
  }
  return done
}
