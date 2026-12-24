// #2124: a search whose research stopped because the research service stopped answering (lib/search/hermes-search.ts,
// research_interrupted) is taken up again once: after a pause the search runs a second round for the companies it has not
// confirmed, and keeps the ones it has. lib/scan/runner.ts decides when; this file holds the pause and how two rounds add up.
import type { DiscoveryRun } from '../discover/run.ts'

const DEFAULT_PAUSE_MS = 60_000
// The claim on a running scan lapses after about 195 s without a renewal (lib/scan/store.ts), so a pause renews it this often.
const RENEW_EVERY_MS = 30_000

/** How long a search waits before its research is taken up again. DAZL_RESEARCH_RESUME_MS=0 turns resuming off. */
export function researchResumeMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.DAZL_RESEARCH_RESUME_MS
  const n = raw === undefined || raw.trim() === '' ? DEFAULT_PAUSE_MS : Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.min(n, 150_000) : DEFAULT_PAUSE_MS
}

/** Waits `ms`, calling `renew` (which renews the claim and throws once the scan was stopped or taken over) before and after each step. */
export async function pauseWhileOwned(ms: number, renew: () => void | Promise<void>): Promise<void> {
  const until = Date.now() + ms
  for (let left = ms; left > 0; left = until - Date.now()) {
    await renew()
    await new Promise<void>(resolve => { setTimeout(resolve, Math.min(left, RENEW_EVERY_MS)) })
  }
  await renew()
}

const added = (a: Record<string, number> = {}, b: Record<string, number> = {}): Record<string, number> => {
  const out = { ...a }
  for (const [k, n] of Object.entries(b)) out[k] = (out[k] ?? 0) + n
  return out
}

/**
 * One search made of two rounds: the leads, pages, requests, searches, spend and sorting counts of both, and every other field,
 * the ending included, from the second round. The second round looked again at every company the first did not confirm, so what
 * it left unchecked (cut_short) is what the search left. The planner's reading is the second round's when its plan gave one, else
 * the first round's: a second plan without one (the no-plan fallback) says nothing about the request.
 */
export function joinedRuns<T extends DiscoveryRun>(first: DiscoveryRun, second: T): T {
  const sorting = first.sorting && second.sorting
    ? { batches: first.sorting.batches + second.sorting.batches, unreadable: first.sorting.unreadable + second.sorting.unreadable,
        proposed: first.sorting.proposed + second.sorting.proposed, off_list: first.sorting.off_list + second.sorting.off_list,
        accepted: first.sorting.accepted + second.sorting.accepted, cut: added(first.sorting.cut, second.sorting.cut) }
    : second.sorting ?? first.sorting
  const people = (first.people_not_looked_up ?? 0) + (second.people_not_looked_up ?? 0)
  const reading = second.reading ?? first.reading
  return {
    ...second,
    leads: [...first.leads, ...second.leads],
    pages: [...new Set([...first.pages, ...second.pages])],
    usd: first.usd + second.usd,
    searches: first.searches + second.searches,
    requests: first.requests + second.requests,
    passes: first.passes + second.passes,
    enriched: first.enriched + second.enriched,
    emailDropped: first.emailDropped + second.emailDropped,
    ...(sorting ? { sorting } : {}),
    ...(people ? { people_not_looked_up: people } : {}),
    ...(reading ? { reading } : {}),
  }
}
