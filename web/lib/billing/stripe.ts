import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type Database from 'better-sqlite3'
import { liveBillingAvailable, liveBillingConfigured, requiresLiveBilling } from '../beta.ts'
import { PLAN_PRICE_USD_MONTHLY, writePlan } from '../plans.ts'
import type { Db, Tx, TxBody } from '../db/client.ts'
import { recordTx } from '../audit.ts'

// Stripe-Signature check: HMAC-SHA256 over `${t}.${rawBody}`, 5-minute replay window.
// Ported from the repo worker's billing.ts, using node:crypto.
export function verifyStripeSignature(payload: string, header: string | null, secret: string, nowMs = Date.now(), toleranceSec = 300): boolean {
  if (!header || !secret) return false
  const parts = header.split(',').map(p => p.split('='))
  const t = parts.find(([k]) => k === 't')?.[1]
  const sigs = parts.filter(([k]) => k === 'v1').map(([, v]) => v)
  if (!t || sigs.length === 0 || !Number.isFinite(Number(t))) return false
  if (Math.abs(nowMs / 1000 - Number(t)) > toleranceSec) return false
  const expected = createHmac('sha256', secret).update(`${t}.${payload}`).digest()
  return sigs.some(s => {
    const b = Buffer.from(s, 'hex')
    return b.length === expected.length && timingSafeEqual(b, expected)
  })
}

export function migrateBilling(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stripe_events (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      processed_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    );
    CREATE INDEX IF NOT EXISTS tenant_plans_customer ON tenant_plans (stripe_customer_id);
    -- Subscriptions Stripe has ended (deleted, canceled, incomplete_expired). Ending is final in Stripe: a resubscribe
    -- is a new subscription id, so an ended id never upgrades a tenant again. PG: 0007_stripe_event_order.sql.
    CREATE TABLE IF NOT EXISTS stripe_ended_subscriptions (
      subscription_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      ended_at INTEGER
    );
  `)
  // 0092_live_checkout.sql. Leave existing workspaces and event receipts intact.
  const columns = (table: string) => new Set((db.pragma(`table_info(${table})`) as { name: string }[]).map(c => c.name))
  const plans = columns('tenant_plans')
  if (!plans.has('checkout_key')) db.exec('ALTER TABLE tenant_plans ADD COLUMN checkout_key TEXT')
  if (!plans.has('checkout_started_at')) db.exec('ALTER TABLE tenant_plans ADD COLUMN checkout_started_at INTEGER')
  if (!plans.has('checkout_session_id')) db.exec('ALTER TABLE tenant_plans ADD COLUMN checkout_session_id TEXT')
  const events = columns('stripe_events')
  if (!events.has('pending_subscription')) db.exec('ALTER TABLE stripe_events ADD COLUMN pending_subscription TEXT')
  if (!events.has('pending_status')) db.exec('ALTER TABLE stripe_events ADD COLUMN pending_status TEXT')
  if (!events.has('pending_at')) db.exec('ALTER TABLE stripe_events ADD COLUMN pending_at INTEGER')
  db.exec('CREATE INDEX IF NOT EXISTS stripe_pending ON stripe_events (pending_subscription, pending_at) WHERE pending_subscription IS NOT NULL')
}

interface StripeObject {
  client_reference_id?: string
  customer?: string
  subscription?: string
  id?: string
  status?: string
  mode?: string
  payment_status?: string
  metadata?: { tenant_id?: string; dazl_price?: string }
  // charges: true once the whole amount is refunded
  refunded?: boolean
  // invoices: the subscription id moved under parent.subscription_details in API version 2025-03-31
  parent?: { subscription_details?: { subscription?: string } }
}
export interface StripeEvent {
  livemode?: boolean
  id: string
  type: string
  // Unix seconds when Stripe created the event. Stripe does not deliver events in order or only once.
  created?: number
  data: { object: StripeObject }
}

function* tenantFor(t: Tx, o: StripeObject): TxBody<string | null> {
  const direct = o.client_reference_id ?? o.metadata?.tenant_id
  if (direct) return direct
  if (o.customer) return (yield* t.get<{ tenant_id: string }>('SELECT tenant_id FROM tenant_plans WHERE stripe_customer_id = ?', [o.customer]))?.tenant_id ?? null
  return null
}

function* link(t: Tx, tenantId: string, customer?: string, subscription?: string): TxBody<void> {
  yield* t.run('INSERT INTO tenant_plans (tenant_id) VALUES (?) ON CONFLICT (tenant_id) DO NOTHING', [tenantId])
  yield* t.run('UPDATE tenant_plans SET stripe_customer_id = COALESCE(?, stripe_customer_id), stripe_subscription_id = COALESCE(?, stripe_subscription_id) WHERE tenant_id = ?', [customer ?? null, subscription ?? null, tenantId])
}

// What a subscription status means for the plan: an explicit policy for every status Stripe documents. `ends` marks the
// subscription as over for good. Unknown statuses return null: never proof of Pro (see applyStripeEvent).
//   active, trialing, past_due          -> Pro (past_due: Stripe is still retrying the payment)
//   canceled, incomplete_expired        -> Free, ended for good
//   unpaid, incomplete, paused          -> Free, can become active again
export const ENTITLING = new Set(['active', 'trialing', 'past_due'])
const ENDED = new Set(['canceled', 'incomplete_expired'])
const NOT_ENTITLING = new Set(['unpaid', 'incomplete', 'paused'])
function statusEffect(status: string | undefined, subscription: string | undefined): { plan: 'pro' | 'free'; subscription?: string; ends: boolean } | null {
  if (status && ENTITLING.has(status)) return { plan: 'pro', subscription, ends: false }
  if (status && ENDED.has(status)) return { plan: 'free', subscription, ends: true }
  if (status && NOT_ENTITLING.has(status)) return { plan: 'free', subscription, ends: false }
  return null
}

// What an event would do to the plan: upgrade, downgrade, or nothing.
function effect(event: StripeEvent): { plan: 'pro' | 'free'; subscription?: string; ends: boolean; status?: string } | null {
  const o = event.data?.object ?? {}
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    if (o.mode !== 'subscription' || (o.payment_status !== undefined && o.payment_status !== 'paid')) return null
    return { plan: 'pro', subscription: o.subscription, ends: false, status: 'active' }
  }
  if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.created') { const fx = statusEffect(o.status, o.id); return fx && { ...fx, status: o.status } }
  if (event.type === 'customer.subscription.deleted') return { plan: 'free', subscription: o.id, ends: true, status: 'canceled' }
  return null
}

// A tie: a non-ending event for the tenant's current subscription, created in the same second as the event that last
// set the plan, which would change the plan. Its order against that event is unknown (created is in whole seconds), so
// the plan comes from the subscription's current status at Stripe instead of from delivery order. (An event for a
// different subscription is not a tie: a new subscription links and upgrades, an old one's downgrade is ignored.)
// A held tie (stripe_reconcile_at = that second) stays a tie for every event of that second until Stripe's answer
// settles it, whatever the plan is meanwhile.
type PlanRow = { plan: string; stripe_subscription_id: string | null; stripe_event_at: number | null; stripe_reconcile_at: number | null }
function isTie(fx: { plan: string; ends: boolean; subscription?: string }, created: number | null, row: PlanRow | undefined): boolean {
  return !fx.ends && !!fx.subscription && fx.subscription === row?.stripe_subscription_id && created !== null
    && row.stripe_event_at != null && created === Number(row.stripe_event_at)
    && (fx.plan !== row.plan || (row.stripe_reconcile_at != null && created === Number(row.stripe_reconcile_at)))
}

// The subscription's current status, read from Stripe (GET, test or live key; no charge). Tests always stub this.
export async function fetchSubscriptionStatus(id: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const res = await fetchImpl(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` }, signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`stripe_${res.status}`)
  const status = ((await res.json()) as { status?: unknown }).status
  if (typeof status !== 'string') throw new Error('stripe_no_status')
  return status
}

function subscriptionKey(tenant: string, customer?: string, subscription?: string) {
  return createHash('sha256').update(JSON.stringify([tenant, customer, subscription])).digest('hex')
}
type PendingUpdate = { at: number; status: string; conflict: boolean }
function* pendingUpdate(t: Tx, key: string, created: number | null): TxBody<PendingUpdate | null> {
  const latest = yield* t.get<{ at: number; first_status: string; last_status: string }>(
    `SELECT pending_at AS at, MIN(pending_status) AS first_status, MAX(pending_status) AS last_status
     FROM stripe_events WHERE pending_subscription = ? GROUP BY pending_at ORDER BY pending_at DESC LIMIT 1`, [key])
  if (!latest || (created !== null && Number(latest.at) < created)) return null
  const at = Number(latest.at)
  // Same-second delivery order cannot distinguish completion from restriction.
  const conflict = latest.first_status !== latest.last_status || (at === created && !ENTITLING.has(latest.first_status))
  return { at, status: latest.first_status, conflict }
}

export interface StripeDeps { subscriptionStatus?: (id: string) => Promise<string>; fetchImpl?: typeof fetch; log?: (line: StripeLogLine) => void }

// A legacy second paid session can arrive while its predecessor is still billable.
// Keep the paid session as a checkout guard even after the predecessor ends. The
// receipt itself must not commit, so the same signed delivery can finish the link.
function* holdCheckout(t: Tx, tenantId: string, event: StripeEvent) {
  const session = event.data.object.id
  if (session) yield* t.run(`UPDATE tenant_plans SET checkout_session_id = ?, checkout_key = NULL, checkout_started_at = NULL
    WHERE tenant_id = ?`, [session, tenantId])
  yield* t.run('DELETE FROM stripe_events WHERE id = ?', [event.id])
}

function* releaseEndedCheckout(t: Tx, tenantId: string, session?: string) {
  if (session) yield* t.run(`UPDATE tenant_plans SET checkout_session_id = NULL, checkout_key = NULL, checkout_started_at = NULL
    WHERE tenant_id = ? AND checkout_session_id = ?`, [tenantId, session])
}

// Apply a verified event. Each Stripe event id is processed once, in one transaction with its plan change: a concurrent
// second delivery waits on the first's event row and then reports 'duplicate'.
// Stripe delivers events out of order, and `created` is in whole seconds, so time alone cannot order two events of the
// same second. The rules, in this order:
//   1. An ended subscription (deleted, canceled, incomplete_expired) stays ended: its id is recorded, and no later or
//      same-second event for it upgrades the tenant again ('stale'). A resubscribe is a new subscription id.
//   2. The end of the tenant's current subscription always downgrades, whatever its timestamp. The end of an older
//      subscription changes nothing ('ignored').
//   3. An event created before the one that last set the plan is 'stale' on the same subscription.
//      A different live checkout replacing an ended subscription needs its own verified, current Stripe status.
//   4. A tie (see isTie: same second, non-ending, would change the plan) is settled by the subscription's current
//      status at Stripe, read before the transaction ('reconciled'), never by delivery order, using the status policy
//      above. Without a usable answer (the read failed, Stripe returned a status the policy does not know, or the tie
//      only appeared under the lock) the tie goes to the restrictive state, Free, at once, and the event is NOT marked
//      processed ('held'): the webhook answers 503, Stripe delivers it again, and the read settles it then. Only an
//      entitling status from Stripe grants Pro on a tie.
// The tenant's plan row is locked (FOR UPDATE on Postgres; SQLite has one writer) before these checks, so two events
// for one tenant processed at the same time are ordered by the rules, not by which commits last.
export type ApplyResult = 'applied' | 'reconciled' | 'held' | 'ignored' | 'stale' | 'duplicate'
export async function applyStripeEvent(db: Db, event: StripeEvent, deps: StripeDeps = {}): Promise<ApplyResult> {
  const eventFx = effect(event)
  const o = event.data?.object ?? {}
  const created = typeof event.created === 'number' && Number.isFinite(event.created) ? event.created : null
  // Pre-check (read only): when this event would tie, read the subscription's status from Stripe now, outside the
  // transaction, so no network call happens while the plan row is locked.
  const liveCheckout = event.livemode === true && event.type.startsWith('checkout.session.')
  let authoritative: string | undefined
  let replacement: { previous: string; pending: PendingUpdate | null } | undefined
  if (eventFx && !eventFx.ends && eventFx.subscription && created !== null) {
    const pre = await db.tx(function* (t) {
      const tenantId = yield* tenantFor(t, o)
      const row = tenantId ? yield* t.get<PlanRow>('SELECT plan, stripe_subscription_id, stripe_event_at, stripe_reconcile_at FROM tenant_plans WHERE tenant_id = ?', [tenantId]) : undefined
      const ended = !!(yield* t.get('SELECT 1 AS x FROM stripe_ended_subscriptions WHERE subscription_id = ?', [eventFx.subscription!]))
      const pending = liveCheckout && tenantId && row?.stripe_subscription_id !== eventFx.subscription
        ? yield* pendingUpdate(t, subscriptionKey(tenantId, o.customer, eventFx.subscription), created) : null
      const previous = liveCheckout && tenantId && row?.stripe_subscription_id && row.stripe_subscription_id !== eventFx.subscription &&
        (yield* t.get('SELECT 1 AS x FROM stripe_ended_subscriptions WHERE subscription_id = ? AND tenant_id = ?', [row.stripe_subscription_id, tenantId]))
        ? row.stripe_subscription_id : null
      return { row, ended, pending, previous }
    })
    if (!pre.ended && pre.previous) {
      // A new customer may legitimately have paid in a second tab. A historical
      // paid event alone is not evidence they still have this workspace's Pro plan.
      replacement = { previous: pre.previous, pending: pre.pending }
      try { authoritative = (await verifiedSubscription(o, deps.fetchImpl))?.status } catch { authoritative = undefined }
    } else if (!pre.ended && (pre.pending?.conflict || isTie(eventFx, created, pre.row))) {
      try { authoritative = await (deps.subscriptionStatus ?? (id => fetchSubscriptionStatus(id)))(eventFx.subscription) } catch { authoritative = undefined } // held below
    }
  }
  let ignoredWhy: IgnoredReason | null = null
  const result = await db.tx(function* (t): TxBody<ApplyResult | 'subscription_conflict'> {
    if ((yield* t.run('INSERT INTO stripe_events (id, type) VALUES (?, ?) ON CONFLICT (id) DO NOTHING', [event.id, event.type])).changes === 0) return 'duplicate'
    const tenantId = yield* tenantFor(t, o)
    if (!tenantId) { ignoredWhy = 'unknown_tenant'; return 'ignored' }
    // One Stripe customer is one tenant's: an event that names this tenant with another tenant's customer changes nothing.
    // The check and the link that follows must be atomic, or two different events naming the same unbound customer for
    // two tenants both pass it at once. On Postgres every event naming this customer first takes a lock on it, held to
    // commit, so the second waits and then reads the first's link (READ COMMITTED: each statement sees what committed
    // before it). SQLite runs one write transaction at a time. A customer two tenants already share (rows from before
    // this check) is refused for both.
    if (o.customer && t.kind === 'pg') yield* t.get("SELECT pg_advisory_xact_lock(hashtextextended('stripe_customer:' || ?, 0)) AS x", [o.customer])
    if (o.customer && (yield* t.get('SELECT 1 AS x FROM tenant_plans WHERE stripe_customer_id = ? AND tenant_id <> ?', [o.customer, tenantId]))) { ignoredWhy = 'customer_conflict'; return 'ignored' }
    if (liveCheckout && eventFx?.subscription && (yield* t.get('SELECT 1 AS x FROM tenant_plans WHERE stripe_subscription_id = ? AND tenant_id <> ?', [eventFx.subscription, tenantId]))) { ignoredWhy = 'customer_conflict'; return 'ignored' }
    if (event.type === 'invoice.payment_failed') return yield* paymentFailed(t, tenantId, o.subscription ?? o.parent?.subscription_details?.subscription, created, event.id)
    // charge.refunded (#404): recorded for the acquisition report, never a plan change (the subscription events decide
    // the plan). The tenant is resolved like every event's (normally the charge's customer, linked at checkout).
    if (event.type === 'charge.refunded') { yield* planEvent(t, tenantId, event, 'billing.refunded', { full: o.refunded === true }); return 'applied' }
    if (!eventFx) return 'ignored'
    yield* t.run('INSERT INTO tenant_plans (tenant_id) VALUES (?) ON CONFLICT (tenant_id) DO NOTHING', [tenantId])
    const row = (yield* t.get<PlanRow>(
      `SELECT plan, stripe_subscription_id, stripe_event_at, stripe_reconcile_at FROM tenant_plans WHERE tenant_id = ?${t.kind === 'pg' ? ' FOR UPDATE' : ''}`, [tenantId]))!
    const current = row.stripe_subscription_id
    // rules 1 and 2 first: they decide without asking Stripe
    if (eventFx.ends && eventFx.subscription) yield* t.run('INSERT INTO stripe_ended_subscriptions (subscription_id, tenant_id, ended_at) VALUES (?, ?, ?) ON CONFLICT (subscription_id) DO NOTHING', [eventFx.subscription, tenantId, created])
    // An expired or canceled subscription stays ended, but it cannot bind a
    // customer or advance this workspace's event clock before paid checkout.
    const pendingKey = subscriptionKey(tenantId, o.customer, eventFx.subscription)
    if (event.livemode === true && event.type.startsWith('customer.subscription.') &&
        (!current || current !== eventFx.subscription)) {
      // Keep the subscription-specific clock without letting a failed attempt affect another.
      if (!eventFx.ends && eventFx.subscription && o.customer && eventFx.status && created !== null) {
        yield* t.run('UPDATE stripe_events SET pending_subscription = ?, pending_status = ?, pending_at = ? WHERE id = ?',
          [pendingKey, eventFx.status, created, event.id])
      }
      return 'ignored'
    }
    if (!eventFx.ends && eventFx.subscription && (yield* t.get('SELECT 1 AS x FROM stripe_ended_subscriptions WHERE subscription_id = ?', [eventFx.subscription]))) {
      if (liveCheckout) yield* releaseEndedCheckout(t, tenantId, o.id)
      return 'stale'
    }
    if (eventFx.plan === 'free' && current && eventFx.subscription && eventFx.subscription !== current) return 'ignored'
    const replacing = liveCheckout && current && current !== eventFx.subscription
    if (replacing && !(yield* t.get('SELECT 1 AS x FROM stripe_ended_subscriptions WHERE subscription_id = ? AND tenant_id = ?', [current, tenantId]))) {
      // A legacy duplicate needs operator reconciliation. Never overwrite a billable subscription or acknowledge the delivery.
      yield* holdCheckout(t, tenantId, event)
      return 'subscription_conflict'
    }
    let fx: { plan: 'pro' | 'free'; subscription?: string; ends: boolean; status?: string } = eventFx
    const tie = isTie(eventFx, created, row)
    const settled = tie && authoritative !== undefined ? statusEffect(authoritative, eventFx.subscription) : null
    if (tie && !settled) {
      // no usable answer from Stripe (no read, or a status the policy does not know): the restrictive state now, and
      // leave the event unprocessed so Stripe delivers it again
      yield* writePlan(t, tenantId, 'free')
      yield* t.run('UPDATE tenant_plans SET stripe_reconcile_at = ? WHERE tenant_id = ?', [created, tenantId])
      yield* t.run('DELETE FROM stripe_events WHERE id = ?', [event.id])
      yield* planEvent(t, tenantId, event, 'billing.plan_held', { plan: 'free', previous: row.plan })
      return 'held'
    }
    if (tie && settled) {
      yield* t.run('UPDATE tenant_plans SET stripe_reconcile_at = NULL WHERE tenant_id = ?', [tenantId])
      fx = { ...settled, status: authoritative }
      if (fx.ends) yield* t.run('INSERT INTO stripe_ended_subscriptions (subscription_id, tenant_id, ended_at) VALUES (?, ?, ?) ON CONFLICT (subscription_id) DO NOTHING', [fx.subscription!, tenantId, created])
    } else if (!replacing && !fx.ends && created !== null && row.stripe_event_at != null && created < Number(row.stripe_event_at)) return 'stale'
    let appliedAt = created
    let reconciled = tie
    if (liveCheckout && current !== fx.subscription) {
      const pending = yield* pendingUpdate(t, pendingKey, created)
      if (replacing || pending) {
        // A newer update while Stripe was being read makes that answer uncertain.
        const sameSnapshot = replacement?.previous === current && replacement?.pending?.at === pending?.at &&
          replacement?.pending?.status === pending?.status && replacement?.pending?.conflict === pending?.conflict
        const status = replacing || pending?.conflict ? authoritative : pending?.status
        const prior = replacing && !sameSnapshot ? null : statusEffect(status, fx.subscription)
        if (!prior) {
          yield* holdCheckout(t, tenantId, event)
          return 'held'
        }
        fx = { ...prior, status }
        appliedAt = pending?.at ?? created
        reconciled = true
        if (fx.ends) {
          yield* t.run('INSERT INTO stripe_ended_subscriptions (subscription_id, tenant_id, ended_at) VALUES (?, ?, ?) ON CONFLICT (subscription_id) DO NOTHING', [fx.subscription!, tenantId, appliedAt])
          yield* releaseEndedCheckout(t, tenantId, o.id)
          return 'stale'
        }
      }
      yield* t.run(`UPDATE tenant_plans SET checkout_session_id = NULL, checkout_started_at = NULL, checkout_key = NULL
        WHERE tenant_id = ? AND (checkout_session_id IS NULL OR checkout_session_id = ?)`, [tenantId, o.id ?? null])
    }
    yield* link(t, tenantId, o.customer, fx.subscription)
    yield* writePlan(t, tenantId, fx.plan)
    if (fx.status) yield* t.run('UPDATE tenant_plans SET subscription_status = ? WHERE tenant_id = ?', [fx.status, tenantId])
    if (replacing) yield* t.run('UPDATE tenant_plans SET stripe_event_at = ?, stripe_reconcile_at = NULL WHERE tenant_id = ?', [appliedAt, tenantId])
    else if (appliedAt !== null) yield* t.run('UPDATE tenant_plans SET stripe_event_at = ? WHERE tenant_id = ? AND (stripe_event_at IS NULL OR stripe_event_at < ?)', [appliedAt, tenantId, appliedAt])
    yield* planEvent(t, tenantId, event, 'billing.plan_changed', { plan: fx.plan, previous: row.plan, status: fx.status ?? null, ends: fx.ends, reconciled })
    return reconciled ? 'reconciled' : 'applied'
  })
  // A verified event naming no tenant this store knows (no client_reference_id or metadata.tenant_id, and a customer id
  // no tenant has), or a tenant whose customer is another tenant's: nothing changes but the event's own processed record,
  // so a replay stays a no-op. Logged, so a misconfigured price, a checkout made outside the app or a subscription moved
  // between customers in Stripe shows up instead of vanishing.
  if (result === 'subscription_conflict') throw new Error('stripe_subscription_conflict')
  if (ignoredWhy) (deps.log ?? logLine)(ignoredLine(event, new Date(), ignoredWhy))
  return result
}

// unknown_tenant: the event names no tenant this store knows. customer_conflict: it names a tenant, but its Stripe customer
// already belongs to another tenant; applying it would link one customer to two tenants (and later customer-only events,
// and the billing portal, to the wrong one), so it changes nothing.
export type IgnoredReason = 'unknown_tenant' | 'customer_conflict'
export interface StripeLogLine { level: 'warn'; type: 'stripe_event'; ts: string; event_id: string; event_type: string; result: 'ignored'; reason: IgnoredReason }
// Only the event's own id and type, each checked against its shape; never a customer, email or amount.
export function ignoredLine(event: StripeEvent, now = new Date(), reason: IgnoredReason = 'unknown_tenant'): StripeLogLine {
  return {
    level: 'warn', type: 'stripe_event', ts: now.toISOString(),
    event_id: /^evt_[A-Za-z0-9]{1,64}$/.test(event.id) ? event.id : '[unrecognized]',
    event_type: /^[a-z_]{1,40}(\.[a-z_]{1,40}){1,3}$/.test(event.type) ? event.type : '[unrecognized]',
    result: 'ignored', reason,
  }
}
const logLine = (l: StripeLogLine) => { process.stdout.write(JSON.stringify(l) + '\n') }

// invoice.payment_failed: Stripe is retrying the payment. The plan never changes here (a failed payment never grants
// Pro, and the policy keeps past_due on Pro until Stripe gives up, which arrives as subscription.updated/deleted); the
// tenant's billing status becomes past_due so Settings can say why, even when Stripe's subscription.updated is late.
// Only for the tenant's current subscription while it is Pro; an invoice of an older or ended subscription, or one
// created before the event that last set the plan, changes nothing.
function* paymentFailed(t: Tx, tenantId: string, subscription: string | undefined, created: number | null, eventId: string): TxBody<ApplyResult> {
  const row = yield* t.get<PlanRow>(
    `SELECT plan, stripe_subscription_id, stripe_event_at, stripe_reconcile_at FROM tenant_plans WHERE tenant_id = ?${t.kind === 'pg' ? ' FOR UPDATE' : ''}`, [tenantId])
  if (!row || !subscription || subscription !== row.stripe_subscription_id) return 'ignored'
  if (yield* t.get('SELECT 1 AS x FROM stripe_ended_subscriptions WHERE subscription_id = ?', [subscription])) return 'stale'
  if (created !== null && row.stripe_event_at != null && created < Number(row.stripe_event_at)) return 'stale'
  if (row.plan !== 'pro') return 'ignored'
  yield* t.run("UPDATE tenant_plans SET subscription_status = 'past_due' WHERE tenant_id = ?", [tenantId])
  if (created !== null) yield* t.run('UPDATE tenant_plans SET stripe_event_at = ? WHERE tenant_id = ? AND (stripe_event_at IS NULL OR stripe_event_at < ?)', [created, tenantId, created])
  yield* planEvent(t, tenantId, { id: eventId, type: 'invoice.payment_failed' }, 'billing.payment_failed', { status: 'past_due' })
  return 'applied'
}

// The audit trail (lib/audit.ts) for a plan change Stripe made: written in the transaction that applies it, so the
// change and its event commit together. The actor is the Stripe service; the Stripe event id is the correlation id.
function auditReference(id: string) {
  return /^evt_[A-Za-z0-9]{1,64}$/.test(id) ? id : 'digest_' + createHash('sha256').update(id).digest('hex')
}

// Deduplication tracks receipt, including stale events. Only the plan audit row
// committed in the same transaction proves that this checkout granted Pro.
export async function checkoutGrantedPro(db: Db, tenantId: string, event: StripeEvent): Promise<boolean> {
  const row = await db.get<{ summary: string }>(
    "SELECT summary FROM audit_events WHERE tenant_id = ? AND actor_kind = 'service' AND actor_id = 'stripe' AND action = 'billing.plan_changed' AND correlation_id = ? LIMIT 1",
    [tenantId, auditReference(event.id)])
  if (!row) return false
  const summary = typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary
  return summary?.plan === 'pro' && summary.event_type === event.type
}

function* planEvent(t: Tx, tenantId: string, event: { id: string; type: string }, action: string, summary: Record<string, unknown>): TxBody<void> {
  const id = /^evt_[A-Za-z0-9]{1,64}$/.test(event.id) ? event.id : null
  yield* recordTx(t, { tenantId, actorId: 'stripe', actorKind: 'service', action, resourceType: 'plan', resourceId: id, correlationId: event.type.startsWith('checkout.session.') ? auditReference(event.id) : id, summary: { ...summary, event_type: event.type } })
}

function baseUrl() {
  return (process.env.PUBLIC_BASE_URL || 'https://dazl.ai').replace(/\/$/, '')
}

async function stripePost(path: string, form: URLSearchParams, fetchImpl: typeof fetch, key?: string): Promise<{ id?: string; url?: string }> {
  const res = await fetchImpl(`https://api.stripe.com/v1/${path}`, {
    method: 'POST', redirect: 'error',
    headers: { ...(key ? { 'Idempotency-Key': key } : {}), authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`stripe_${res.status}`)
  return (await res.json()) as { id?: string; url?: string }
}

// The previous live checkout set client_reference_id and subscription metadata,
// but no session metadata. Verify the subscription on Stripe across the cutover.
export async function liveProSession(event: StripeEvent, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const o = event.data?.object
  if (event.livemode !== true || !o?.client_reference_id || !o.customer || !o.subscription ||
      !/^sub_[A-Za-z0-9]+$/.test(o.subscription) || !process.env.STRIPE_PRICE_PRO) return false
  if (o.metadata?.tenant_id || o.metadata?.dazl_price) {
    return o.metadata.tenant_id === o.client_reference_id && o.metadata.dazl_price === process.env.STRIPE_PRICE_PRO
  }
  return !!(await verifiedSubscription(o, fetchImpl))
}

async function verifiedSubscription(o: StripeObject, fetchImpl: typeof fetch = fetch): Promise<{ status?: string } | null> {
  if (!o.client_reference_id || !o.customer || !o.subscription ||
      !/^sub_[A-Za-z0-9]+$/.test(o.subscription) || !process.env.STRIPE_PRICE_PRO) return null
  const response = await fetchImpl(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(o.subscription)}`, {
    headers: { authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY },
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
  })
  if (!response.ok) throw new Error('stripe_subscription_unavailable')
  const sub = await response.json()
  return sub?.livemode === true && sub.id === o.subscription && sub.customer === o.customer &&
    sub.metadata?.tenant_id === o.client_reference_id && sub.items?.has_more === false &&
    sub.items.data?.length === 1 && sub.items.data[0]?.price?.id === process.env.STRIPE_PRICE_PRO ? sub : null
}

// A legacy link shared by multiple tenants must never grant portal or checkout access.
// Read both the ID and its ownership in the same database snapshot.
async function billingCustomer(db: Db, tenantId: string) {
  const row = await db.get<{ stripe_customer_id: string | null; shared: number }>(
    `SELECT p.stripe_customer_id, CASE WHEN EXISTS (
       SELECT 1 FROM tenant_plans other WHERE other.stripe_customer_id = p.stripe_customer_id AND other.tenant_id <> p.tenant_id
     ) THEN 1 ELSE 0 END AS shared FROM tenant_plans p WHERE p.tenant_id = ?`, [tenantId])
  if (row?.shared) throw new Error('stripe_customer_conflict')
  return row
}

// A row lock protects the claim across processes. Stripe I/O always happens outside the transaction.
// A crashed creator cannot publish its URL after a newer claim has replaced it.
async function claimCheckout(db: Db, tenantId: string, expected?: { expired: string } | { reuse: string; customer: string | null }) {
  return db.tx(function* (t) {
    yield* t.run('INSERT INTO tenant_plans (tenant_id) VALUES (?) ON CONFLICT (tenant_id) DO NOTHING', [tenantId])
    const row = (yield* t.get<{ plan: string; stripe_subscription_id: string | null; stripe_customer_id: string | null
      checkout_key: string | null; checkout_session_id: string | null; checkout_started_at: number | null }>(
      `SELECT plan, stripe_subscription_id, stripe_customer_id, checkout_key, checkout_session_id, checkout_started_at
       FROM tenant_plans WHERE tenant_id = ?${t.kind === 'pg' ? ' FOR UPDATE' : ''}`, [tenantId]))!
    // A webhook may have linked a different customer while we were checking the price.
    if (row.stripe_customer_id && (yield* t.get('SELECT 1 AS x FROM tenant_plans WHERE stripe_customer_id = ? AND tenant_id <> ?', [row.stripe_customer_id, tenantId]))) {
      throw new Error('stripe_customer_conflict')
    }
    if (row.plan === 'pro' || (row.stripe_subscription_id &&
        !(yield* t.get('SELECT 1 AS x FROM stripe_ended_subscriptions WHERE subscription_id = ?', [row.stripe_subscription_id])))) {
      throw new Error('subscription_exists')
    }
    // A paid event, replacement session or account update can arrive during Stripe's GET.
    // Revalidation is read-only and must never reserve a new session on mismatch.
    if (expected && 'reuse' in expected) {
      if (row.checkout_session_id !== expected.reuse || row.stripe_customer_id !== expected.customer) throw new Error('checkout_pending')
      return { existing: expected.reuse, customer: row.stripe_customer_id } as const
    }
    const expired = expected?.expired
    if (expired && row.checkout_session_id !== expired) throw new Error('checkout_pending')
    if (!expired && row.checkout_session_id) return { existing: row.checkout_session_id, customer: row.stripe_customer_id } as const
    const now = Math.floor(Date.now() / 1000)
    if (!expired && row.checkout_key && now - Number(row.checkout_started_at) < 60) throw new Error('checkout_pending')
    const key = randomUUID()
    yield* t.run('UPDATE tenant_plans SET checkout_key = ?, checkout_started_at = ?, checkout_session_id = NULL WHERE tenant_id = ?', [key, now, tenantId])
    return { key, customer: row.stripe_customer_id } as const
  })
}

export async function createCheckoutUrl(db: Db, tenantId: string, email: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const row = await billingCustomer(db, tenantId)
  const live = liveBillingAvailable()
  const price = process.env.STRIPE_PRICE_PRO ?? ''
  if (live) {
    const response = await fetchImpl('https://api.stripe.com/v1/prices/' + price + '?expand%5B%5D=product', {
      headers: { authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY },
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) throw new Error('stripe_price_unavailable')
    const p = await response.json()
    if (p?.id !== price || p.livemode !== true || p.active !== true || p.product?.active !== true ||
        p.product.name !== 'dazl Pro' || p.currency !== 'usd' || p.unit_amount !== PLAN_PRICE_USD_MONTHLY.pro * 100 ||
        p.type !== 'recurring' || p.billing_scheme !== 'per_unit' || p.transform_quantity != null ||
        p.custom_unit_amount != null || p.recurring?.interval !== 'month' || p.recurring.interval_count !== 1 ||
        p.recurring.usage_type !== 'licensed') throw new Error('stripe_price_mismatch')
  } else if (requiresLiveBilling()) {
    throw new Error('live_checkout_disabled')
  }
  const form = new URLSearchParams({
    mode: 'subscription',
    'line_items[0][price]': price,
    'line_items[0][quantity]': '1',
    client_reference_id: tenantId,
    'subscription_data[metadata][tenant_id]': tenantId,
    success_url: `${baseUrl()}/app/settings?billing=success`,
    cancel_url: `${baseUrl()}/app/settings?billing=cancelled`,
  })
  if (live) {
    form.set('metadata[tenant_id]', tenantId)
    form.set('metadata[dazl_price]', price)
    form.set('subscription_data[metadata][dazl_price]', price)
    form.set('currency', 'usd')
    form.set('adaptive_pricing[enabled]', 'false')
  }
  let customer = row?.stripe_customer_id
  let key: string | undefined
  if (live) {
    let claim = await claimCheckout(db, tenantId)
    if (claim.existing) {
      const response = await fetchImpl('https://api.stripe.com/v1/checkout/sessions/' + encodeURIComponent(claim.existing), {
        headers: { authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY },
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) throw new Error('stripe_session_unavailable')
      const session = await response.json()
      if (session?.id !== claim.existing || session.livemode !== true || session.client_reference_id !== tenantId ||
          (session.metadata?.tenant_id && session.metadata.tenant_id !== tenantId)) throw new Error('stripe_session_mismatch')
      // Paid legacy sessions may lack session metadata. Never return their URLs.
      if (session.status === 'open' && session.metadata?.tenant_id === tenantId && session.metadata.dazl_price === price && session.url) {
        if ((session.customer ?? null) !== claim.customer) throw new Error('stripe_session_mismatch')
        await claimCheckout(db, tenantId, { reuse: claim.existing, customer: claim.customer })
        return session.url
      }
      // Completion can race a cancellation or an expired subscription before the first paid webhook.
      // A completed session alone is never permission to open another one.
      const ended = session.status === 'complete' && typeof session.subscription === 'string' &&
        await db.get('SELECT 1 AS x FROM stripe_ended_subscriptions WHERE tenant_id = ? AND subscription_id = ?', [tenantId, session.subscription])
      if (session.status !== 'expired' && !ended) throw new Error('checkout_pending')
      claim = await claimCheckout(db, tenantId, { expired: claim.existing })
    }
    if (!claim.key) throw new Error('checkout_pending')
    key = claim.key
    customer = claim.customer
  }
  if (customer) form.set('customer', customer)
  else form.set('customer_email', email)
  const out = await stripePost('checkout/sessions', form, fetchImpl, key)
  if (key) {
    if (!out.id || !out.url) throw new Error('stripe_session_unavailable')
    const saved = await db.run('UPDATE tenant_plans SET checkout_session_id = ? WHERE tenant_id = ? AND checkout_key = ? AND checkout_session_id IS NULL',
      [out.id, tenantId, key])
    if (saved.changes !== 1) throw new Error('checkout_pending')
  }
  if (!out.url) throw new Error('stripe_no_url')
  return out.url
}

export async function createPortalUrl(db: Db, tenantId: string, fetchImpl: typeof fetch = fetch): Promise<string | null> {
  if (requiresLiveBilling() && !liveBillingConfigured()) throw new Error('live_portal_disabled')
  const row = await billingCustomer(db, tenantId)
  if (!row?.stripe_customer_id) return null
  const out = await stripePost('billing_portal/sessions', new URLSearchParams({ customer: row.stripe_customer_id, return_url: `${baseUrl()}/app/settings` }), fetchImpl)
  return out.url ?? null
}
