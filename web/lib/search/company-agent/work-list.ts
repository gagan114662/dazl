// The companies one search has found, and where the research of each stands. This list is the search's source of truth: the
// scheduler learns what to research next, and records what became of it, only through the interface below. Nothing else
// keeps a second copy.
//
// A company is in exactly one state:
//   waiting      found, not yet researched
//   running      one worker is researching it, and holds it until a stated time (its lease)
//   finished     researched; its record is stored with it
//   unfinished   not researched, or not to the end, with the reason (and whatever record there was)
//
// Two rules the interface exists to keep, whoever implements it:
//   1. One company is never researched by two workers at once. claimNext hands a company to one caller only, and a result is
//      stored only from the worker that holds the company.
//   2. A worker that stops (its process was killed mid-search) does not lose its companies: a company whose lease has run out
//      without being renewed is offered again by claimNext, to whichever worker asks next.
//
// MemoryWorkList keeps the list in the process, which is enough for one search run by one process. Every method is
// asynchronous so that a list kept in the database can take its place without the scheduler or the agent changing: there,
// claimNext is one atomic statement (the row is taken and marked in the same step), and a search picked up again after a
// restart reads the same rows and carries on with what was not finished.
export type WorkState = 'waiting' | 'running' | 'finished' | 'unfinished'

export interface WorkItem<C, R> {
  /** the company's key within its search: the same company found twice is one entry */
  id: string
  candidate: C
  /** higher is researched first; among equals, the one found first */
  priority: number
  state: WorkState
  /** who holds it while it is running, and until when */
  worker: string | null
  lease_until: number | null
  /** how many times its research was started */
  attempts: number
  result: R | null
  /** why it is unfinished */
  reason: string | null
}
export interface WorkCounts { waiting: number; running: number; finished: number; unfinished: number }

export interface CompanyWorkList<C, R> {
  /** Puts newly found companies on the list. A company already on it is left exactly as it is. Returns how many were new. */
  add(found: Array<{ id: string; candidate: C; priority: number }>): Promise<number>
  /** Hands the caller the next company to research and marks it running under the caller's name until now + leaseMs. A company
   *  left running by a worker whose lease ran out counts as waiting. Null when there is nothing to hand out right now. */
  claimNext(worker: string, leaseMs: number): Promise<WorkItem<C, R> | null>
  /** The worker is still researching it: the lease is extended. False when the company is no longer this worker's. */
  renew(id: string, worker: string, leaseMs: number): Promise<boolean>
  /** Stores the record of a finished company. False (and nothing stored) when the company is not this worker's to finish. */
  saveResult(id: string, worker: string, result: R): Promise<boolean>
  /** Ends a company as not researched, with why, and the record so far when there is one. With a worker named it must be that
   *  worker's running company; with none, it must still be waiting. False when it is neither. */
  markUnfinished(id: string, worker: string | null, reason: string, partial?: R | null): Promise<boolean>
  list(): Promise<Array<WorkItem<C, R>>>
  counts(): Promise<WorkCounts>
}

export class MemoryWorkList<C, R> implements CompanyWorkList<C, R> {
  private readonly items = new Map<string, WorkItem<C, R> & { order: number }>()
  private readonly now: () => number
  constructor(now: () => number = Date.now) { this.now = now }

  async add(found: Array<{ id: string; candidate: C; priority: number }>): Promise<number> {
    let added = 0
    for (const f of found) {
      if (this.items.has(f.id)) continue
      this.items.set(f.id, { id: f.id, candidate: f.candidate, priority: f.priority, state: 'waiting', worker: null, lease_until: null, attempts: 0, result: null, reason: null, order: this.items.size })
      added++
    }
    return added
  }

  // The whole choice and the marking happen without a pause in between: no second caller can be handed the same company.
  async claimNext(worker: string, leaseMs: number): Promise<WorkItem<C, R> | null> {
    const now = this.now()
    let best: (WorkItem<C, R> & { order: number }) | null = null
    for (const item of this.items.values()) {
      const free = item.state === 'waiting' || (item.state === 'running' && item.lease_until !== null && item.lease_until <= now)
      if (free && (best === null || item.priority > best.priority || (item.priority === best.priority && item.order < best.order))) best = item
    }
    if (!best) return null
    best.state = 'running'
    best.worker = worker
    best.lease_until = now + leaseMs
    best.attempts++
    return this.copy(best)
  }

  async renew(id: string, worker: string, leaseMs: number): Promise<boolean> {
    const item = this.held(id, worker)
    if (!item) return false
    item.lease_until = this.now() + leaseMs
    return true
  }

  async saveResult(id: string, worker: string, result: R): Promise<boolean> {
    const item = this.held(id, worker)
    if (!item) return false
    Object.assign(item, { state: 'finished', worker: null, lease_until: null, result, reason: null })
    return true
  }

  async markUnfinished(id: string, worker: string | null, reason: string, partial: R | null = null): Promise<boolean> {
    const item = worker === null ? this.items.get(id) : this.held(id, worker)
    if (!item || (worker === null && item.state !== 'waiting')) return false
    Object.assign(item, { state: 'unfinished', worker: null, lease_until: null, result: partial, reason })
    return true
  }

  async list(): Promise<Array<WorkItem<C, R>>> { return [...this.items.values()].map(item => this.copy(item)) }

  async counts(): Promise<WorkCounts> {
    const out: WorkCounts = { waiting: 0, running: 0, finished: 0, unfinished: 0 }
    for (const item of this.items.values()) out[item.state]++
    return out
  }

  // A company is a worker's own while it is running under that worker's name. A worker whose lease ran out still holds it until
  // another worker takes it: finishing late is better than researching it twice.
  private held(id: string, worker: string): (WorkItem<C, R> & { order: number }) | null {
    const item = this.items.get(id)
    return item && item.state === 'running' && item.worker === worker ? item : null
  }
  private copy(item: WorkItem<C, R> & { order: number }): WorkItem<C, R> {
    const { order: _order, ...rest } = item
    return { ...rest }
  }
}
