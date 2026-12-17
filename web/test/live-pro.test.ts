import { test } from 'node:test'
import assert from 'node:assert/strict'
import { billingAvailable, liveBillingAvailable } from '../lib/beta.ts'
import { applyStripeEvent, createCheckoutUrl } from '../lib/billing/stripe.ts'
import { readPlan } from '../lib/plans.ts'
import { bothEngines } from './helpers/engines.ts'

const config = { DAZL_ENV: 'production', PUBLIC_BASE_URL: 'https://dazl.ai', BILLING_AVAILABLE: '1',
  STRIPE_SECRET_KEY: 'rk_live_fixture', STRIPE_PRICE_PRO: 'price_fixture',
  STRIPE_WEBHOOK_SECRET: 'whsec_fixture' }

test('live Pro requires production, the billing switch, exact origin and complete live configuration', () => {
  assert.equal(billingAvailable(config), true)
  const slot = { ...config, DAZL_ENV: undefined, DAZL_RELEASE: '/srv/releases/dazl-abcdef01-prod' }
  assert.equal(liveBillingAvailable(slot), true)
  assert.equal(liveBillingAvailable({ ...slot, DAZL_ENV: 'staging' }), false)
  assert.equal(liveBillingAvailable({ ...slot, DAZL_RELEASE: undefined }), false)
  for (const key of Object.keys(config)) assert.equal(liveBillingAvailable({ ...config, [key]: '' }), false, key)
  for (const change of [{ DAZL_ENV: 'staging' }, { PUBLIC_BASE_URL: 'https://dazl.ai.example' },
    { STRIPE_SECRET_KEY: 'sk_test_fixture' }, { STRIPE_PRICE_PRO: 'price_bad/path' }]) {
    assert.equal(liveBillingAvailable({ ...config, ...change }), false)
  }
})

bothEngines('live checkout checks the exact price before opening a customer session', async ({ db }) => {
  const previous = { ...process.env }
  Object.assign(process.env, config)
  try {
    const recurring = { interval: 'month', interval_count: 1, usage_type: 'licensed' }
    const price = { id: 'price_fixture', active: true, livemode: true, product: { active: true, name: 'dazl Pro' },
      type: 'recurring', currency: 'usd', unit_amount: 4900, billing_scheme: 'per_unit', recurring }
    let override: object = {}
    let sessions = 0
    const request: typeof fetch = async (url, options) => {
      assert.equal(options?.redirect, 'error')
      if (String(url) === 'https://api.stripe.com/v1/prices/price_fixture?expand%5B%5D=product') return Response.json({ ...price, ...override })
      assert.equal(String(url), 'https://api.stripe.com/v1/checkout/sessions')
      sessions++
      const form = new URLSearchParams(String(options?.body))
      assert.equal(form.get('line_items[0][price]'), price.id)
      assert.equal(form.get('metadata[tenant_id]'), 'workspace')
      assert.equal(form.get('subscription_data[metadata][dazl_price]'), price.id)
      assert.equal(form.get('success_url'), 'https://dazl.ai/app/settings?billing=success')
      return Response.json({ url: 'https://checkout.stripe.com/fixture' })
    }
    const start = () => createCheckoutUrl(db, 'workspace', 'test@example.com', request)
    for (override of [{ currency: 'cad' }, { unit_amount: 4999 }, { id: 'price_other' }, { active: false },
      { livemode: false }, { product: null }, { recurring: { ...recurring, interval: 'year' } },
      { recurring: { ...recurring, interval_count: 2 } }, { billing_scheme: 'tiered' }]) {
      await assert.rejects(start, /stripe_price_mismatch/)
    }
    assert.equal(sessions, 0)
    override = {}
    await start()
    assert.equal(sessions, 1)
    delete process.env.BILLING_AVAILABLE
    await assert.rejects(start, /live_checkout_disabled/)
    assert.equal(sessions, 1)
  } finally {
    for (const key of Object.keys(config)) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})

bothEngines('live subscription creation cannot grant Pro before paid checkout', async ({ db }) => {
  const meta = { tenant_id: 'workspace', dazl_price: 'price_fixture' }
  const sub = { customer: 'cus_fixture', metadata: meta, id: 'sub_fixture', status: 'active' }
  await applyStripeEvent(db, { id: 'evt_first', livemode: true, type: 'customer.subscription.created', created: 1, data: { object: sub } })
  assert.equal(await readPlan(db, 'workspace'), 'free')
  const paid = { id: 'evt_paid', livemode: true, type: 'checkout.session.completed', created: 2,
    data: { object: { mode: 'subscription', payment_status: 'paid', subscription: sub.id, customer: sub.customer,
      metadata: meta, client_reference_id: meta.tenant_id } } }
  assert.equal(await applyStripeEvent(db, paid), 'applied')
  assert.equal(await applyStripeEvent(db, paid), 'duplicate')
  assert.equal(await readPlan(db, 'workspace'), 'pro')
  assert.equal(await readPlan(db, 'other'), 'free')
  await applyStripeEvent(db, { id: 'evt_cancel', livemode: true, type: 'customer.subscription.deleted', created: 3, data: { object: sub } })
  assert.equal(await readPlan(db, 'workspace'), 'free')
})
