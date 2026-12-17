// In-process queue adapter: the reference implementation of the QueueAdapter
// contract, and the adapter a single-process deployment can use today for
// workloads that do not need to survive a restart. It is deliberately free of
// better-sqlite3 and Next imports so its tests run with plain `node --test`.
//
// Fairness model: among tenants with claimable work and room under
// perTenantInFlight, the tenant whose oldest eligible item is oldest wins
// (inter-tenant head-of-line FIFO); within a tenant, oldest eligible first.
// This is bounded sharing, NOT proven weighted fairness: perTenantInFlight
// caps how many slots one tenant can hold, but a tenant with an old finite
// backlog keeps winning the head-of-line comparison until that backlog
// drains, so no unconditional starvation-freedom claim is made. It still
// strictly improves on claimKeyedJob's global FIFO, where one tenant's CSV
// batch sits ahead of EVERY slot; here other tenants claim in parallel up
// to maxInFlight. Scope note: adapter behavior only - production claiming
// is unchanged until a later wiring PR.
//
// Known limits: claim() is O(N) over stored items (fine at expected scale;
// the SQL backend uses an index instead), and FIFO within a tenant means a
// tenant's manual scan queues behind its own earlier CSV batch (per-kind
// lanes are future work). Caller-supplied ids must be unique per run,
// including terminal items: a completed item keeps its id, so a recurring
// workload must mint a fresh id each run (e.g. scan_jobs already does).

import { randomBytes } from 'node:crypto'
import { backoffSeconds, DEFAULT_BACKOFF, type BackoffPolicy } from './backoff.ts'
import {
  DEFAULT_LEASE_S,
  DEFAULT_MAX_ATTEMPTS,
  type Claim,
  type ClaimOptions,
  type EnqueueInput,
  type EnqueueResult,
  type FailOptions,
  type FailOutcome,
  type QueueAdapter,
  type WorkItem,
  type WorkStatus,
} from './types.ts'

const nowS = () => Math.floor(Date.now() / 1000)

export class InProcessQueue implements QueueAdapter {
  private items = new Map<string, WorkItem>()
  // Dedupe index tenantId -> kind -> dedupeKey -> item id, kept only while
  // the item is active (pending or claimed). Terminal items release the key
  // so a recurring workload (weekly monitor) can enqueue its next run.
  // Nested maps (not a concatenated string) keep the tuple collision-free
  // for arbitrary strings: ('a','bc','d') and ('ab','c','d') stay distinct,
  // as do values containing any would-be delimiter (#909).
  private dedupe = new Map<string, Map<string, Map<string, string>>>()
  // Item id -> its dedupe tuple, so release removes exactly that tuple.
  private dedupeOf = new Map<string, readonly [string, string, string]>()
  private byToken = new Map<number, string>()
  private tokenCounter = 0
  private backoff: BackoffPolicy
  private rng: () => number

  constructor(opts: { backoff?: Partial<BackoffPolicy>; rng?: () => number } = {}) {
    this.backoff = { ...DEFAULT_BACKOFF, ...opts.backoff }
    this.rng = opts.rng ?? Math.random
  }

  private dedupeGet(tenantId: string, kind: string, key: string): string | undefined {
    return this.dedupe.get(tenantId)?.get(kind)?.get(key)
  }

  private dedupeSet(tenantId: string, kind: string, key: string, id: string): void {
    let byKind = this.dedupe.get(tenantId)
    if (!byKind) this.dedupe.set(tenantId, (byKind = new Map()))
    let byKey = byKind.get(kind)
    if (!byKey) byKind.set(kind, (byKey = new Map()))
    byKey.set(key, id)
    this.dedupeOf.set(id, [tenantId, kind, key])
  }

  private dedupeRelease(id: string): void {
    const tuple = this.dedupeOf.get(id)
    if (!tuple) return
    this.dedupeOf.delete(id)
    const [tenantId, kind, key] = tuple
    const byKind = this.dedupe.get(tenantId)
    const byKey = byKind?.get(kind)
    if (!byKind || !byKey || byKey.get(key) !== id) return
    byKey.delete(key)
    if (byKey.size === 0) byKind.delete(kind)
    if (byKind.size === 0) this.dedupe.delete(tenantId)
  }

  enqueue(input: EnqueueInput): EnqueueResult {
    if (input.maxBacklog !== undefined) throw new Error('maxBacklog admission is DbQueue only')
    const now = input.now ?? nowS()
    if (input.dedupeKey) {
      const existing = this.dedupeGet(input.tenantId, input.kind, input.dedupeKey)
      if (existing) {
        const item = this.items.get(existing)
        if (item && (item.status === 'pending' || item.status === 'claimed')) return { id: item.id, created: false }
      }
    }
    const id = input.id ?? randomBytes(12).toString('hex')
    if (this.items.has(id)) throw new Error(`queue item id already exists: ${id}`)
    const item: WorkItem = {
      id,
      tenantId: input.tenantId,
      kind: input.kind,
      status: 'pending',
      attempts: 0,
      maxAttempts: input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      notBefore: input.notBefore ?? now,
      createdAt: now,
      claimedAt: null,
      leaseExpiresAt: null,
      claimToken: null,
      lastError: null,
    }
    this.items.set(id, item)
    if (input.dedupeKey) this.dedupeSet(input.tenantId, input.kind, input.dedupeKey, id)
    return { id, created: true }
  }

  claim(opts: ClaimOptions = {}): Claim | null {
    // Lanes and round-robin order are the shared adapter's (DbQueue); refuse rather than silently ignore them.
    if (opts.lane || (opts.order && opts.order !== 'fifo')) throw new Error('lane / round_robin claims are DbQueue only')
    const now = opts.now ?? nowS()
    const lease = opts.leaseSeconds ?? DEFAULT_LEASE_S
    const maxInFlight = opts.maxInFlight ?? 3
    const perTenant = opts.perTenantInFlight ?? 1
    this.reapExpired(now)

    let inFlight = 0
    const tenantInFlight = new Map<string, number>()
    for (const it of this.items.values()) {
      if (it.status === 'claimed') {
        inFlight++
        tenantInFlight.set(it.tenantId, (tenantInFlight.get(it.tenantId) ?? 0) + 1)
      }
    }
    if (inFlight >= maxInFlight) return null

    const kinds = opts.kinds ? new Set(opts.kinds) : null
    const tenants = opts.tenants ? new Set(opts.tenants) : null
    const except = opts.exceptIds ? new Set(opts.exceptIds) : null
    // Best (oldest) eligible item per tenant, over tenants with capacity left.
    let best: WorkItem | null = null
    const headByTenant = new Map<string, WorkItem>()
    for (const it of this.items.values()) {
      if (it.status !== 'pending' || it.notBefore > now) continue
      if (kinds && !kinds.has(it.kind)) continue
      if (tenants && !tenants.has(it.tenantId)) continue
      if (except && except.has(it.id)) continue
      if ((tenantInFlight.get(it.tenantId) ?? 0) >= perTenant) continue
      const head = headByTenant.get(it.tenantId)
      if (!head || it.createdAt < head.createdAt || (it.createdAt === head.createdAt && it.id < head.id)) headByTenant.set(it.tenantId, it)
    }
    for (const head of headByTenant.values()) {
      if (!best || head.createdAt < best.createdAt || (head.createdAt === best.createdAt && head.tenantId < best.tenantId)) best = head
    }
    if (!best) return null

    const token = ++this.tokenCounter
    best.status = 'claimed'
    best.attempts += 1
    best.claimedAt = now
    best.leaseExpiresAt = now + lease
    best.claimToken = token
    this.byToken.set(token, best.id)
    return { item: { ...best }, token, leaseExpiresAt: best.leaseExpiresAt }
  }

  private ownedBy(token: number): WorkItem | null {
    const id = this.byToken.get(token)
    if (!id) return null
    const item = this.items.get(id)
    if (!item || item.status !== 'claimed' || item.claimToken !== token) return null
    return item
  }

  private release(item: WorkItem, status: WorkStatus, error: string | null): void {
    item.status = status
    item.claimedAt = null
    item.leaseExpiresAt = null
    item.lastError = error
    if (item.claimToken !== null) this.byToken.delete(item.claimToken)
    item.claimToken = null
    if (status === 'done' || status === 'failed') this.dedupeRelease(item.id)
  }

  complete(token: number): boolean {
    const item = this.ownedBy(token)
    if (!item) return false
    this.release(item, 'done', null)
    return true
  }

  fail(token: number, opts: FailOptions = {}): FailOutcome {
    const item = this.ownedBy(token)
    if (!item) return 'stale'
    const now = opts.now ?? nowS()
    const error = (opts.error ?? 'error').slice(0, 200) // matches scan_jobs.error cap
    const retryable = opts.retryable !== false
    if (!retryable || item.attempts >= item.maxAttempts) {
      this.release(item, 'failed', error)
      return 'failed'
    }
    item.notBefore = now + backoffSeconds(item.attempts, this.backoff, this.rng)
    this.release(item, 'pending', error)
    return 'retry'
  }

  reapExpired(now: number = nowS()): number {
    let n = 0
    for (const it of this.items.values()) {
      if (it.status !== 'claimed' || it.leaseExpiresAt === null || it.leaseExpiresAt > now) continue
      // A timed-out attempt fails as 'timeout' once attempts are spent;
      // otherwise it re-pends WITH backoff. This deliberately diverges from
      // reapStaleJobs (which re-pends immediately): a crash-looping job must
      // not spin through its remaining attempts as fast as the lease expires.
      if (it.attempts >= it.maxAttempts) this.release(it, 'failed', 'timeout')
      else {
        it.notBefore = now + backoffSeconds(it.attempts, this.backoff, this.rng)
        this.release(it, 'pending', it.lastError)
      }
      n++
    }
    return n
  }

  get(id: string): WorkItem | undefined {
    const it = this.items.get(id)
    return it ? { ...it } : undefined
  }

  depth(opts: { tenantId?: string; kind?: string; status?: WorkStatus } = {}): number {
    let n = 0
    for (const it of this.items.values()) {
      if (opts.tenantId && it.tenantId !== opts.tenantId) continue
      if (opts.kind && it.kind !== opts.kind) continue
      if (opts.status && it.status !== opts.status) continue
      n++
    }
    return n
  }
}
