// #2550: the team read (team-read.ts) of a search's company list, up to its first LIST_READ_MOST companies with a website of their
// own, with each company's people shown in the search as soon as its answer is checked. The search host reads the websites
// (ops/list_pages.py, through ops/company_pages.py) and sends each company's pages as they are read; the small model reads them a
// few companies to a question; every name and address is checked here against those pages; the checked people go back to the
// search host, which shows them beside their company in the list (company-list.tsx) and keeps them for the contact crawler, and a
// lead whose research named one of them takes the address kept for them (withTeamEmail).
import type { CheckedLead } from '../discover/check.ts'
import { samePerson } from '../discover/enrich.ts'
import { SpendRefused } from '../llm/spend-guard.ts'
import { isGenericInbox, nameBound } from '../outreach/generic-inbox.ts'
import { accountHost, accountSite } from '../scan/company-identity.ts'
import { htmlToText } from '../scan/fetch-page.ts'
import { searchHost } from './company-base.ts'
import { letters, readTeams, type TeamAsk, type TeamCompany, type TeamPerson, type TeamRead } from './team-read.ts'

export const LIST_READ_MOST = 1000
// Questions asked at once when the caller does not say. A search asks as many as the gateway has slots and holds each until a
// slot is free that no search's research holds (hermes-search.ts GATEWAY_SLOTS).
const TOGETHER = 3
// The longest a list's read may take, and what it leaves of the search's own time. A stopped read still waits for the questions
// it has out, each up to two minutes (hermes-search.ts), and the search then needs a minute to finish in.
const LONGEST_MS = 15 * 60_000
const LEAVES_MS = 3 * 60_000
// A search renews its lease (lib/scan/store.ts STALE_RUNNING_S, never under about three minutes) at each question and each step of
// its research, and one whose lease runs out is taken for a dead one and ended. Once its research is done it waits for this read
// alone, and the host can send nothing for minutes (a site that asks for a minute between requests), so the read renews it this often.
export const LEASE_RENEW_MS = 30_000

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

// The lines of an NDJSON answer as they arrive. A line is parsed only once it is whole: text after the last line break was cut off.
async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder(), reader = body.getReader()
  let held = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      held += decoder.decode(value, { stream: true })
      let end: number
      while ((end = held.indexOf('\n')) >= 0) {
        const line = held.slice(0, end).trim()
        held = held.slice(end + 1)
        if (line) yield JSON.parse(line)
      }
    }
  } finally {
    // A reader that stops early (the list's last line, a refusal) lets the host's stream go instead of holding it open.
    await reader.cancel().catch(() => {})
  }
}

const authorized = () => {
  const token = process.env.DAZL_HERMES_GATEWAY_TOKEN
  if (!token) throw new Error('gateway_auth_missing')
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
}

/** What the read may spend: `usd` in all, `spent` what its answered questions cost, `worst` the most one question can cost. */
export interface ReadShare { usd: number; spent: () => number; worst: (prompt: string) => number }

/** A question of the read. `stop` is aborted once the read is stopped: it ends the question's wait for a gateway slot, never a
 *  question already sent. */
export type ListAsk = (prompt: string, companies: TeamCompany[], stop: AbortSignal) => Promise<string>

/** Reads a list's companies' team pages and sends the checked people back to the search host. Never throws for one company: a
 *  failed question or a row the host did not keep is counted. It stops, saying why, when `ask` throws something `goOn` refuses
 *  (a refused budget or an unknown charge), when a question could take it past its share with no other question out, when the
 *  search is stopped or `renew` (the search's lease, every LEASE_RENEW_MS while the read runs) fails, when the host's answer
 *  ends before its last line, or after LONGEST_MS. */
export async function readListTeams(listId: string, ask: ListAsk, o: { goOn: (error: unknown) => boolean; share?: ReadShare; signal?: AbortSignal; within?: number; most?: number; fetch?: typeof fetch; jobId?: string; together?: number; renew?: () => Promise<void>; onPeople?: (website: string, people: TeamPerson[]) => void }): Promise<ListRead> {
  const began = Date.now(), get = o.fetch ?? fetch
  const done: ListRead = { sites: 0, read: 0, with_person: 0, with_email: 0, not_saved: 0, stopped: null, ms: 0 }
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(Math.max(0, Math.min(LONGEST_MS, (o.within ?? Infinity) - LEAVES_MS))), ...(o.signal ? [o.signal] : [])])
  const save = async (rows: TeamRead[], companies: Map<string, string | null>) => {
    done.read += rows.length
    done.with_person += rows.filter(r => r.people.length).length
    done.with_email += rows.filter(r => r.emails.length).length
    for (const r of rows) { const website = companies.get(r.company_id); if (website) o.onPeople?.(website, r.people) }
    try {
      const answer = await get(`${searchHost()}/companies/${listId}/people`, {
        method: 'POST', headers: authorized(), signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ rows: rows.map(r => ({ company_id: r.company_id, website: companies.get(r.company_id) ?? null, people: r.people, emails: r.emails })) }),
      })
      const kept = Number(object(answer.ok ? await answer.json() : null).kept ?? 0)
      done.not_saved += rows.length - kept
    } catch { done.not_saved += rows.length }
  }
  // A question is asked only when its worst cost fits the share beside what is spent and what the questions still out may cost,
  // so questions asked at once cannot together pass it. One that fits only with fewer out waits for one of them to end, so asking
  // more at once never ends the read sooner; one that does not fit with none out ends it.
  let out = 0, refused: unknown = null, lost = false, freed = Promise.withResolvers<void>()
  const asking: TeamAsk = async (prompt, batch) => {
    if (!o.share) return ask(prompt, batch, signal)
    const worst = o.share.worst(prompt)
    while (o.share.spent() + out + worst > o.share.usd) {
      if (!out) throw new SpendRefused('team_read_share')
      await freed.promise
      signal.throwIfAborted()
    }
    out += worst
    try { return await ask(prompt, batch, signal) } finally { out -= worst; freed.resolve(); freed = Promise.withResolvers<void>() }
  }
  const renewing = o.renew && setInterval(() => { o.renew!().catch(() => { lost = true; stop.abort() }) }, LEASE_RENEW_MS)
  try {
    const answer = await get(`${searchHost()}/companies/${listId}/pages`, { method: 'POST', headers: authorized(), body: JSON.stringify({ most: o.most ?? LIST_READ_MOST }), signal })
    if (!answer.ok || !answer.body) { done.stopped = `host_${answer.status}`; return done }
    const websites = new Map<string, string | null>()
    let ended = false
    async function* sites(): AsyncGenerator<TeamCompany> {
      for await (const line of lines(answer.body!)) {
        if (object(line).done === true) { ended = true; return }
        const site = listedSite(line)
        // A shared host (a social or directory page) is nobody's own website: the people it prints are not this company's.
        if (!site || !accountHost(site.website)) continue
        done.sites++
        websites.set(site.id, site.website)
        yield site
      }
    }
    // A refusal stops the host's stream too, so no question waits on a site still being read.
    await readTeams(sites(), asking, {
      together: o.together ?? TOGETHER, signal,
      onError: error => { if (o.goOn(error)) return true; refused ??= error; stop.abort(); return false },
      onRead: rows => save(rows, websites),
    })
    // The host read sites it never sent: what came is kept, and the read says it is not the whole list.
    if (!ended) done.stopped = 'host_stream_cut'
  } catch (thrown) {
    const error = refused ?? thrown
    done.stopped = refused === null && signal.aborted ? (o.signal?.aborted || lost ? 'search_stopped' : 'took_too_long') : error instanceof Error && /^[a-z_:]{1,60}$/.test(error.message) ? error.message : 'failed'
  } finally {
    if (renewing) clearInterval(renewing)
    stop.abort()
    done.ms = Date.now() - began
    console.info(JSON.stringify({ type: 'company_list_team_read', job_id: o.jobId, ...done }))
  }
  return done
}

// #2606: the people a list's team read checked, by the host of the website it read (accountHost).
export type TeamPeople = ReadonlyMap<string, readonly TeamPerson[]>
const NO_EMAIL_FOUND = new Set(['no_verified_email_or_linkedin', 'linkedin_only_no_verified_work_email'])
// A lead whose research named a person and found no address of theirs takes the one the team read kept for that same person on the
// same website: printed whole on a page of the company's own site that names them, and tied to them and nobody else (team-read.ts).
// Only the address joins; the person, the title and the proof stay the research's. Two people the read lists whose names both match
// the lead's (Peter Lund and Peter J. Lund) join nothing, whether one, both or neither has an address: the lead's person may be either.
// Two different addresses for the person join none, whatever their shape.
// The address must also spell the person's name (nameBound): the final save stores it as their own address, which the lead card shows
// only then (card.ts discoverContact). One the team read kept only for where it stands, or that carries only their initials, would leave
// the lead with no address shown.
export function withTeamEmail(lead: CheckedLead, read: TeamPeople): CheckedLead {
  if (lead.email || !lead.person || lead.buyer_excluded || lead.request_reply) return lead
  const host = accountHost(lead.domain), site = accountSite(lead.domain), person = lead.person
  const named = (host ? read.get(host) ?? [] : []).filter(p => samePerson(person, p.name))
  if (new Set(named.map(p => letters(p.name))).size !== 1) return lead
  const found = named.filter(p => !!p.email && !!p.email_source_url && !isGenericInbox(p.email) && accountSite(p.email.split('@')[1]) === site)
  if (!found.length || new Set(found.map(p => p.email)).size !== 1) return lead
  const [own] = found
  if (!nameBound(own!.email!.split('@')[0]!, person)) return lead
  const reason = lead.contact_research && NO_EMAIL_FOUND.has(lead.contact_research.reason) ? (lead.title ? 'verified_work_email' : 'own_name_email_role_unconfirmed') : null
  return { ...lead, email: own!.email, email_source_url: own!.email_source_url!, ...(reason ? { contact_research: { ...lead.contact_research!, reason } } : {}) }
}
