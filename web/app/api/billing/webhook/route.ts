import { NextRequest, NextResponse } from 'next/server'
import { liveBillingConfigured } from '@/lib/beta'
import { getDb } from '@/lib/db/client'
import { paymentAccountForDb, queuePendingLifecycleDb, recordLifecycleEventDb } from '@/lib/outreach/lifecycle'
import { applyStripeEvent, checkoutGrantedPro, verifyStripeSignature, type StripeEvent } from '@/lib/billing/stripe'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'

// Stripe calls this directly: no session. Authenticity comes only from the
// signature over the raw body. With no STRIPE_WEBHOOK_SECRET the endpoint is off.
export async function POST(req: NextRequest) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET
  if (!secret) return NextResponse.json({ error: 'Webhook disabled' }, { status: 503 })
  const raw = await req.text()
  if (!verifyStripeSignature(raw, req.headers.get('stripe-signature'), secret)) return NextResponse.json({ error: 'Bad signature' }, { status: 400 })
  let event: StripeEvent
  try {
    event = JSON.parse(raw)
  } catch {
    return NextResponse.json({ error: 'Bad payload' }, { status: 400 })
  }
  if (!event?.id || !event?.type) return NextResponse.json({ error: 'Bad payload' }, { status: 400 })
  const key = process.env.STRIPE_SECRET_KEY ?? ''
  if ((event.livemode === true && /^(sk|rk)_test_/.test(key)) ||
      (event.livemode === false && /^(sk|rk)_live_/.test(key))) {
    return NextResponse.json({ error: 'Stripe environment mismatch' }, { status: 400 })
  }
  // A signed Checkout completion can precede settlement. Wait for a paid
  // subscription before changing access or recording a marketing conversion.
  const checkout = event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded'
  // Keep processing cancellations when new purchases are paused.
  if (process.env.DAZL_ENV === 'production' || event.livemode === true || /^(sk|rk)_live_/.test(key)) {
    if (!liveBillingConfigured() || event.livemode !== true) {
      return NextResponse.json({ error: 'Stripe environment mismatch' }, { status: 400 })
    }
    const obj = event.data?.object
    if (checkout && (!obj?.metadata?.tenant_id || obj.metadata.dazl_price !== process.env.STRIPE_PRICE_PRO ||
        obj.client_reference_id !== obj.metadata.tenant_id)) {
      return NextResponse.json({ result: 'ignored' })
    }
  }
  if (checkout) {
    const session = event.data?.object
    if (session?.mode !== 'subscription' || session.payment_status !== 'paid' || !session.subscription) {
      return NextResponse.json({ result: 'ignored' })
    }
  }
  try {
    const db = await getDb()
    const result = await applyStripeEvent(db, event)
    // #417: a paid subscription is a conversion - stop acquisition work queued for the paying ACCOUNT's email.
    // The identity is the account bound to the checkout (client_reference_id/metadata), never the buyer-typed
    // Stripe email, which proves no ownership. Verified email converts now; unverified queues a durable pending
    // conversion that verification completes. After applyStripeEvent so a held tie records nothing twice; the
    // event itself is idempotent. A store failure answers 503: Stripe retries, the replayed event comes back as
    // 'duplicate' (not 'held'), and this block completes the conversion then.
    if (checkout && (result === 'applied' || result === 'duplicate' || result === 'reconciled')) {
      try {
        const o = (event.data?.object ?? {}) as { client_reference_id?: unknown; metadata?: { tenant_id?: unknown } }
        const tenantId = typeof o.client_reference_id === 'string' && o.client_reference_id ? o.client_reference_id : typeof o.metadata?.tenant_id === 'string' && o.metadata.tenant_id ? o.metadata.tenant_id : null
        const granted = tenantId && (result === 'applied' || await checkoutGrantedPro(db, tenantId, event))
        const account = tenantId && granted ? await paymentAccountForDb(db, tenantId) : null
        if (tenantId && account) {
          if (account.verified) await recordLifecycleEventDb(db, 'payment', account.email, tenantId)
          else await queuePendingLifecycleDb(db, 'payment', account.email, tenantId)
        }
      } catch (e) {
        captureError(e, { source: 'route', where: '/api/billing/webhook:lifecycle', method: 'POST', ref: event.id, requestId: requestIdOf(req) })
        return NextResponse.json({ error: 'Could not record conversion' }, { status: 503 }) // Stripe retries; the replay completes the conversion
      }
    }
    // 'held': a same-second tie Stripe could not settle yet; the restrictive plan is in place and the event is not
    // marked processed, so answering 503 makes Stripe deliver it again
    if (result === 'held') return NextResponse.json({ result }, { status: 503 })
    return NextResponse.json({ result })
  } catch (e) {
    captureError(e, { source: 'route', where: '/api/billing/webhook', method: 'POST', ref: event.id, requestId: requestIdOf(req) })
    return NextResponse.json({ error: 'Could not process' }, { status: 500 }) // Stripe will retry
  }
}
