// ONE admission queue for every request this process sends to the public OpenStreetMap Nominatim service (its usage policy: at most one
// request per second, an identifying User-Agent). The place resolver (lib/geo/resolve-place.ts) and the free site finder
// (lib/connectors/free-site-finder.ts) both pass through it, so two features can never add up to more than the policy allows.
// A caller waits for the one before it to be admitted, re-reads the shared clock, sleeps out the gap and checks its abort at its turn:
// two callers can never compute the same wait and start together.
export const NOMINATIM_GAP_MS = 1_100
export type GateDeps = { signal?: AbortSignal; sleep?: (ms: number) => Promise<void>; now?: () => number }

let lastAdmitted = 0
let turn: Promise<void> = Promise.resolve()
let waiting = 0

// How many callers are queued right now: a caller that would wait too long can give up instead (fail soft).
export const nominatimQueueDepth = (): number => waiting

export async function admitNominatim(deps: GateDeps = {}): Promise<boolean> {
  const before = turn
  let done!: () => void
  turn = new Promise<void>(r => { done = r })
  waiting++
  try {
    await before
    if (deps.signal?.aborted) return false
    const now = deps.now ?? Date.now
    const wait = lastAdmitted + NOMINATIM_GAP_MS - now()
    if (wait > 0) await (deps.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms))))(wait)
    if (deps.signal?.aborted) return false
    lastAdmitted = now()
    return true
  } finally { waiting--; done() }
}

// test-only: forget the pacing clock
export const resetNominatimGate = (): void => { lastAdmitted = 0; turn = Promise.resolve(); waiting = 0 }
