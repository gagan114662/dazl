// The owner's Clay routine (Clay Public API v0, developers.clay.com, read 2026-12-25): a named person and their company -> their work
// email. One run takes 1 to 100 items and answers 202 with a run id; its results are then read until the run says complete.
// The key travels only in the clay-api-key header. Nothing here logs a key, a name or an address.
import { SpendRefused } from '../llm/spend-guard.ts'
import { OWNER_POOL_LIMIT_REASON } from '../llm/spend-pool.ts'
import { reserveScanSpend, unitCostUsd } from '../scan/spend-cap.ts'

const CLAY_API = 'https://api.clay.com/public/v0'
export const CLAY_ROUTINE = 'function:t_0tqiktzTADnRzny5QpK'
// The routine's own output name, as the owner's Clay workspace defines it.
export const CLAY_WORK_EMAIL = 'Work Email'
// Clay allows 300 requests a minute per workspace (developers.clay.com, rate limits). A run still unfinished after WAIT_MS keeps its
// claims: whatever it finds later is not read, and those leads are not looked up again.
const POLL_MS = 3_000, WAIT_MS = 120_000, REQUEST_MS = 20_000
const EMAIL = /^[a-z0-9._%+-]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/

// A stop means Clay refused the run before it started (or the search's spend cap refused it first), so nothing was charged.
export type ClayStop = 'auth' | 'rate_limited' | 'refused' | 'spend_refused'
// uncertain: no readable answer for that person (the run failed, was unreachable or had not finished): it may have been charged.
export type ClayAnswer = { status: 'found'; email: string } | { status: 'none' } | { status: 'uncertain' }
export interface ClayPerson { name: string; domain: string; company: string }
export interface ClayOptions { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void>; clock?: () => number; alive?: () => boolean; waitMs?: number }
// sent: how many people, from the start of the list, were asked about; answers holds one entry for each of them, in order.
export interface ClayRun { sent: number; stopped: ClayStop | null; answers: ClayAnswer[] }

type Item = { id?: unknown; status?: unknown; result?: unknown }
type Hold = Awaited<ReturnType<typeof reserveScanSpend>>

// Each person is reserved on the search's own spend cap first (lib/scan/spend-cap.ts). A full limit (the search's cap or the account's
// day or month) sends that person and the rest nothing, and the people reserved before it are still asked. Any other refusal (the ledger
// could not be written, the search lost its job, an earlier charge is unknown) means no reservation can be relied on: nobody is asked.
// Clay reports no charge per item, so every person it answered about is settled at the reserved price.
const LIMIT_FULL = new Set(['over_cap', OWNER_POOL_LIMIT_REASON])
export async function clayWorkEmails(people: ClayPerson[], key: string, o: ClayOptions = {}): Promise<ClayRun> {
  const holds: Hold[] = []
  let stopped: ClayStop | null = null
  while (holds.length < Math.min(people.length, 100)) {
    try { holds.push(await reserveScanSpend('clay.lookup', () => unitCostUsd('clay.lookup', 1))) } catch (e) {
      if (!(e instanceof SpendRefused)) { await giveBack(holds); throw e }
      stopped = 'spend_refused'
      if (LIMIT_FULL.has(e.reason)) break
      await giveBack(holds)
      return { sent: 0, stopped, answers: [] }
    }
  }
  if (!holds.length) return { sent: 0, stopped, answers: [] }
  const asked = people.slice(0, holds.length)
  const answer = await run(asked, key, o)
  if (answer.status === 'stop') {
    await giveBack(holds)
    return { sent: 0, stopped: answer.why, answers: [] }
  }
  for (const [i, a] of answer.answers.entries()) {
    const hold = holds[i]
    if (a.status === 'uncertain') hold?.uncertain()
    else if (hold) await hold.settle(hold.usd)
  }
  return { sent: asked.length, stopped, answers: answer.answers }
}

async function giveBack(holds: Hold[]): Promise<void> { for (const hold of holds) await hold?.settle(0) }

async function run(people: ClayPerson[], key: string, o: ClayOptions): Promise<{ status: 'stop'; why: ClayStop } | { status: 'sent'; answers: ClayAnswer[] }> {
  const fetchImpl = o.fetchImpl ?? fetch
  const unknown = (): { status: 'sent'; answers: ClayAnswer[] } => ({ status: 'sent', answers: people.map(() => ({ status: 'uncertain' })) })
  // Item ids are positions, so no internal id leaves dazl. The input names are the routine's own.
  const items = people.map((p, i) => ({ id: `lead-${i + 1}`, inputs: { 'Full Name': p.name, 'Company Domain': p.domain, 'Company Name': p.company } }))
  let runId: unknown
  try {
    const res = await fetchImpl(`${CLAY_API}/routines/${CLAY_ROUTINE}/run`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS),
      headers: { 'clay-api-key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
    })
    // checked before the body: a refusal need not answer in JSON, and a 4xx means the run never started
    if (res.status === 401 || res.status === 403) return { status: 'stop', why: 'auth' }
    if (res.status === 429) return { status: 'stop', why: 'rate_limited' }
    if (res.status >= 400 && res.status < 500) return { status: 'stop', why: 'refused' }
    if (res.status !== 202 && res.status !== 200) return unknown()
    runId = ((await res.json()) as { routine_run_id?: unknown } | null)?.routine_run_id
  } catch { return unknown() }
  if (typeof runId !== 'string' || !runId) return unknown()
  const data = await results(fetchImpl, key, runId, o)
  const byId = new Map<string, Item>()
  for (const item of data) if (typeof item.id === 'string' && !byId.has(item.id)) byId.set(item.id, item)
  return { status: 'sent', answers: items.map(({ id }) => read(byId.get(id))) }
}

function read(item: Item | undefined): ClayAnswer {
  if (!item || item.status !== 'complete') return { status: 'uncertain' }
  const raw = item.result && typeof item.result === 'object' ? (item.result as Record<string, unknown>)[CLAY_WORK_EMAIL] : null
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return EMAIL.test(email) ? { status: 'found', email } : { status: 'none' }
}

// Reads the run until it is complete, following every page of a complete run. When the wait ends first, the items that had finished
// by then are kept (Clay returns them beside its progress counters).
async function results(fetchImpl: typeof fetch, key: string, runId: string, o: ClayOptions): Promise<Item[]> {
  const sleep = o.sleep ?? (ms => new Promise<void>(done => setTimeout(done, ms)))
  const clock = o.clock ?? Date.now
  const until = clock() + (o.waitMs ?? WAIT_MS)
  const base = `${CLAY_API}/routines/run/${encodeURIComponent(runId)}/results?limit=100`
  let partial: Item[] = []
  for (;;) {
    const page = await get(fetchImpl, key, base)
    if (page?.status === 'complete') {
      const data = [...page.data]
      for (let cursor = page.cursor; cursor;) {
        const next = await get(fetchImpl, key, `${base}&cursor=${encodeURIComponent(cursor)}`)
        if (next?.status !== 'complete') break
        data.push(...next.data)
        cursor = next.cursor
      }
      return data
    }
    if (page) partial = page.data
    if (clock() + POLL_MS > until || o.alive?.() === false) return partial
    await sleep(POLL_MS)
  }
}

async function get(fetchImpl: typeof fetch, key: string, url: string): Promise<{ status: 'complete' | 'in_progress'; data: Item[]; cursor?: string } | null> {
  try {
    const res = await fetchImpl(url, { redirect: 'error', headers: { 'clay-api-key': key }, signal: AbortSignal.timeout(REQUEST_MS) })
    if (res.status !== 200 && res.status !== 202) return null
    const body = await res.json() as { status?: unknown; data?: unknown; cursor?: unknown } | null
    const data = Array.isArray(body?.data) ? body.data.filter((x): x is Item => !!x && typeof x === 'object') : []
    if (res.status === 200 && body?.status === 'complete') return { status: 'complete', data, ...(typeof body.cursor === 'string' && body.cursor ? { cursor: body.cursor } : {}) }
    return { status: 'in_progress', data }
  } catch { return null }
}
