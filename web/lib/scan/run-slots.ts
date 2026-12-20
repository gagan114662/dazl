// Concurrency budget for scan execution. BOTH the legacy runner loop and the queue bridge consume from this one
// budget, so mixed tenant mode (some tenants on the queue, some legacy) can NEVER exceed SCAN_MAX_CONCURRENT in
// total - separate counters would silently double the provider/host exposure ceiling.
//
// Two bounds, and a scan needs both (#1396):
//   - this process's own counter (below): how many scans this process runs at once. It bounds the process's memory
//     and is what a store outage falls back to.
//   - the shared slots (lib/shared/limits.ts, in the app's store): how many scans run at once across every process.
//     Each process asks for one of its own SCAN_MAX_CONCURRENT slot numbers, so with every process on the same setting
//     the total is that setting, whatever the number of processes; a process with a smaller setting (the worker,
//     lib/scan/worker.ts) only ever takes the low slot numbers. A process that dies stops renewing its slots and they
//     free themselves SCAN_SLOT_TTL_MS later; a restarted process therefore starts no scan beyond the limit while the
//     old process's slots are still inside that window.
// If the store cannot answer, the shared bound is skipped (said on stderr) and the process's own counter still holds:
// what every process did before this.
// Routes can be bundled separately by Next; one process must still share one counter.
import type { DbLike } from '../db/client.ts'
import { holdSlot, limitStore, type LimitKey } from '../shared/limits.ts'

const key = Symbol.for('dazl.scan.local.slots')
const counts = globalThis as unknown as Record<symbol, { active: number } | undefined>
const slots = counts[key] ??= { active: 0 }
export function maxConcurrent(): number { return Number(process.env.SCAN_MAX_CONCURRENT || 3) }
export function slotAvailable(): boolean { return slots.active < maxConcurrent() }
export function acquireSlot(): void { slots.active++ }
export function releaseSlot(): void { slots.active-- }

export const SCAN_SLOTS: LimitKey = { scope: 'scan' }
export const SCAN_SLOT_TTL_MS = 90_000
export interface SlotOptions { clock?: () => number; heartbeat?: boolean }

// Gives a place back. Safe to call twice and never rejects; the promise is done when the store has the release (a
// caller that hands the place straight to someone else waits for it, everyone else need not).
export type Release = () => Promise<void>

// One shared slot, without waiting: a release function, or null when every slot is held by a live process.
// A store that cannot answer gives a release that frees nothing (the caller's own counter is then the only bound).
export async function holdSharedScanSlot(store: DbLike, o: SlotOptions = {}): Promise<Release | null> {
  try {
    const held = await holdSlot(await limitStore(store), SCAN_SLOTS, maxConcurrent(), { ttlMs: SCAN_SLOT_TTL_MS, clock: o.clock, heartbeat: o.heartbeat })
    if (!held) return null
    let open = true
    return async () => {
      if (!open) return
      open = false
      await held.release().catch(() => { /* the slot's lease runs out on its own */ })
    }
  } catch (e) {
    console.error('scan slots: shared store unavailable; limiting scans within this process only', e instanceof Error ? e.message.slice(0, 120) : 'error')
    return async () => {}
  }
}

// A scan's place: this process's counter and one shared slot. The counter is taken before the store is asked, so two
// kicks in one process can never both see its last free place. Returns a release function, or null when nothing may
// start now. The counter is given back at once (synchronously) on release, the shared slot as soon as the store has it.
export async function holdScanSlot(store: DbLike, o: SlotOptions = {}): Promise<Release | null> {
  if (!slotAvailable()) return null
  acquireSlot()
  let shared: Release | null = null
  try { shared = await holdSharedScanSlot(store, o) } finally { if (!shared) releaseSlot() }
  if (!shared) return null
  const releaseShared = shared
  let open = true
  return () => { if (!open) return Promise.resolve(); open = false; releaseSlot(); return releaseShared() }
}

// Up to `want` places, taken before a runner's claim loop so that the loop itself awaits nothing (a claim loop that
// yielded between claims would pick up, in the same kick, a scan that had just gone back to pending). Fewer, or none,
// when the limits allow fewer; the caller gives back what it does not use.
export async function holdScanSlots(store: DbLike, want: number, o: SlotOptions = {}): Promise<Release[]> {
  const places: Release[] = []
  while (places.length < want) {
    const place = await holdScanSlot(store, o)
    if (!place) break
    places.push(place)
  }
  return places
}
