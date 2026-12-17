import { test } from 'node:test'
import assert from 'node:assert/strict'
import { billingAvailable, liveBillingAvailable, liveBillingConfigured, requiresLiveBilling, stripeTestCheckoutConfigured } from '../lib/beta.ts'
import { applyStripeEvent, createCheckoutUrl, createPortalUrl, liveProSession } from '../lib/billing/stripe.ts'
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

test('production slots require live billing even when purchases are paused or sandbox credentials are present', () => {
  const slot = { ...config, DAZL_ENV: undefined, DAZL_RELEASE: '/srv/releases/dazl-abcdef01-prod' }
  const paused = { ...slot, BILLING_AVAILABLE: '0' }
  assert.equal(billingAvailable(paused), false)
  assert.equal(requiresLiveBilling(paused), true)
  assert.equal(liveBillingConfigured(paused), true, 'portal and live cancellations remain available')
  for (const DAZL_ENV of [undefined, 'production', 'staging', '']) {
    for (const STRIPE_SECRET_KEY of ['sk_test_fixture', 'rk_test_fixture', undefined]) {
      const env = { ...slot, DAZL_ENV, STRIPE_SECRET_KEY }
      assert.equal(requiresLiveBilling(env), true)
      assert.equal(liveBillingConfigured(env), false)
      assert.equal(stripeTestCheckoutConfigured(env), false)
      assert.equal(billingAvailable(env), false)
    }
  }
  const sandbox = { ...config, DAZL_ENV: 'staging', STRIPE_SECRET_KEY: 'sk_test_fixture' }
  assert.equal(requiresLiveBilling(sandbox), false)
  assert.equal(stripeTestCheckoutConfigured(sandbox), true)
  assert.equal(billingAvailable(sandbox), true)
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
      assert.equal(form.get('currency'), 'usd')
      assert.equal(form.get('adaptive_pricing[enabled]'), 'false')
      assert.equal(form.get('metadata[tenant_id]'), 'workspace')
      assert.equal(form.get('subscription_data[metadata][dazl_price]'), price.id)
      assert.equal(form.get('success_url'), 'https://dazl.ai/app/settings?billing=success')
      return Response.json({ id: 'cs_live_fixture', url: 'https://checkout.stripe.com/fixture' })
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
    process.env.STRIPE_SECRET_KEY = 'sk_test_fixture'
    await assert.rejects(start, /live_checkout_disabled/)
    await assert.rejects(createPortalUrl(db, 'workspace', request), /live_portal_disabled/)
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

test('a paid checkout opened before deployment must match Stripe workspace, customer and price', async () => {
  const old = process.env.STRIPE_PRICE_PRO
  const oldKey = process.env.STRIPE_SECRET_KEY
  process.env.STRIPE_PRICE_PRO = config.STRIPE_PRICE_PRO
  process.env.STRIPE_SECRET_KEY = config.STRIPE_SECRET_KEY
  try {
    const obj = { client_reference_id: 'a', subscription: 'sub_abc', customer: 'cus_abc', payment_status: 'paid' }
    const event = { id: 'evt_abc', type: 'checkout.session.completed', livemode: true, data: { object: obj } }
    const sub = { id: obj.subscription, customer: obj.customer, livemode: true, metadata: { tenant_id: 'a' },
      items: { has_more: false, data: [{ price: { id: config.STRIPE_PRICE_PRO } }] } }
    const fetchSub = (changes: object): typeof fetch => async () => Response.json({ ...sub, ...changes })
    assert.equal(await liveProSession(event, fetchSub({})), true)
    for (const changes of [{ customer: 'cus_other' }, { metadata: { tenant_id: 'b' } }, { livemode: false },
      { items: { has_more: false, data: [{ price: { id: 'price_other' } }] } }]) {
      assert.equal(await liveProSession(event, fetchSub(changes)), false)
    }
    await assert.rejects(() => liveProSession(event, async () => new Response(null, { status: 503 })), /unavailable/)
    const tagged = { ...obj, metadata: { tenant_id: 'a', dazl_price: config.STRIPE_PRICE_PRO } }
    const noFetch = async (): Promise<never> => { throw new Error('unexpected fetch') }
    assert.equal(await liveProSession({ ...event, data: { object: tagged } }, noFetch), true)
    assert.equal(await liveProSession({ ...event, data: { object: { ...tagged, client_reference_id: 'b' } } }, noFetch), false)
  } finally {
    if (old === undefined) delete process.env.STRIPE_PRICE_PRO
    else process.env.STRIPE_PRICE_PRO = old
    if (oldKey === undefined) delete process.env.STRIPE_SECRET_KEY
    else process.env.STRIPE_SECRET_KEY = oldKey
  }
})

bothEngines('#2252 an expired checkout cannot bind a workspace or suppress its other paid checkout', async ({ db }) => {
  // Two checkout tabs, delivered out of order. Preserve the ended-subscription
  // record even when an unbound subscription ends before the paid session arrives.
  const tenant = 'workspace'
  const metadata = { tenant_id: tenant, dazl_price: config.STRIPE_PRICE_PRO }
  const expired = { id: 'sub_expired', customer: 'cus_expired', metadata, status: 'incomplete_expired' }
  const end = { id: 'evt_expired', type: 'customer.subscription.updated', livemode: true,
    created: 30, data: { object: expired } }
  const checkout = (id: string, subscription: string, customer: string, created: number) => ({
    id, type: 'checkout.session.completed', livemode: true, created, data: { object: {
      client_reference_id: tenant, subscription, customer, metadata, mode: 'subscription', payment_status: 'paid',
    } },
  })
  assert.equal(await applyStripeEvent(db, end), 'ignored')
  assert.equal(await applyStripeEvent(db, end), 'duplicate')
  const row = await db.get('SELECT stripe_customer_id, stripe_subscription_id, stripe_event_at FROM tenant_plans WHERE tenant_id = ?', [tenant])
  assert.deepEqual(row, { stripe_customer_id: null, stripe_subscription_id: null, stripe_event_at: null })
  assert.equal(await applyStripeEvent(db, checkout('evt_old', expired.id, expired.customer, 20)), 'stale')
  assert.equal(await readPlan(db, tenant), 'free')
  assert.equal(await applyStripeEvent(db, checkout('evt_other', 'sub_paid', 'cus_paid', 25)), 'applied')
  assert.equal(await readPlan(db, tenant), 'pro')
  assert.equal(await applyStripeEvent(db, { ...end, id: 'evt_end_again', type: 'customer.subscription.deleted' }), 'ignored')
  assert.equal(await readPlan(db, tenant), 'pro')
})

bothEngines('#2252 two tabs cannot expose two live checkouts or overwrite an existing subscription', async ({ db }) => {
  const before = { ...process.env }
  Object.assign(process.env, config)
  try {
    let posts = 0, state = 'open'
    const keys = new Set<string>()
    const request: typeof fetch = async (url, options) => {
      if (String(url).includes('/prices/')) return Response.json({
        id: config.STRIPE_PRICE_PRO, livemode: true, active: true, product: { active: true, name: 'dazl Pro' },
        currency: 'usd', unit_amount: 4900, type: 'recurring', billing_scheme: 'per_unit',
        recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
      })
      if (options?.method === 'POST') {
        posts++
        keys.add(new Headers(options.headers).get('idempotency-key') ?? '')
      }
      return Response.json({ id: 'cs_live_' + posts, status: options?.method === 'POST' ? 'open' : state, livemode: true, client_reference_id: 'workspace', subscription: 'sub_ended',
        metadata: { tenant_id: 'workspace', dazl_price: config.STRIPE_PRICE_PRO }, url: 'https://checkout.stripe.com/session' + posts })
    }
    const start = () => createCheckoutUrl(db, 'workspace', 'test@example.com', request)
    const tabs = await Promise.allSettled([start(), start()])
    assert.ok(tabs.some(t => t.status === 'fulfilled'))
    assert.equal(posts, 1)
    assert.equal(keys.has(''), false)
    assert.equal(await start(), 'https://checkout.stripe.com/session1')
    state = 'complete'
    await assert.rejects(start, /checkout_pending/)
    assert.equal(posts, 1)
    await applyStripeEvent(db, { type: 'customer.subscription.deleted', id: 'evt_cancel_early', created: 1, livemode: true,
      data: { object: { id: 'sub_ended', customer: 'cus_test', metadata: { tenant_id: 'workspace' } } } })
    await start()
    assert.equal(posts, 2)
    assert.equal(keys.size, 2)
    state = 'expired'
    await start()
    assert.equal(posts, 3)
    const paid = (n: number) => ({ id: 'evt_paid' + n, type: 'checkout.session.completed', livemode: true, created: n,
      data: { object: { customer: 'cus_test', client_reference_id: 'workspace', mode: 'subscription',
        payment_status: 'paid', subscription: 'sub_' + n } } })
    assert.equal(await applyStripeEvent(db, paid(1)), 'applied')
    await assert.rejects(applyStripeEvent(db, paid(2)), /stripe_subscription_conflict/)
    assert.deepEqual(await db.get('SELECT stripe_subscription_id FROM tenant_plans WHERE tenant_id = ?', ['workspace']), { stripe_subscription_id: 'sub_1' })
    await assert.rejects(start, /subscription_exists/)

    // A late paid webhook can arrive between claiming an open Checkout and receiving its URL.
    await db.run("INSERT INTO tenant_plans (tenant_id, checkout_session_id) VALUES ('race', 'cs_existing')")
    const delayed: typeof fetch = async (url, options) => {
      if (String(url).includes('/prices/')) return request(url, options)
      assert.equal(String(url), 'https://api.stripe.com/v1/checkout/sessions/cs_existing')
      const other = paid(3)
      Object.assign(other.data.object, { customer: 'cus_late', client_reference_id: 'race', id: 'cs_late' })
      assert.equal(await applyStripeEvent(db, other), 'applied')
      return Response.json({ id: 'cs_existing', status: 'open', livemode: true, client_reference_id: 'race',
        metadata: { tenant_id: 'race', dazl_price: config.STRIPE_PRICE_PRO }, url: 'https://checkout.stripe.com/other' })
    }
    await assert.rejects(createCheckoutUrl(db, 'race', 'test@example.com', delayed), /subscription_exists/)
    assert.equal(await readPlan(db, 'race'), 'pro')
  } finally {
    for (const key of Object.keys(config)) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
  }
})

bothEngines('#2252 a newer unpaid update arriving before checkout survives replay and allows recovery', async ({ db }) => {
  const sub = { id: 'sub_a', status: 'unpaid', customer: 'cus_a', metadata: { tenant_id: 'ws' } }
  const update = { id: 'evt_unpaid', livemode: true, created: 30, type: 'customer.subscription.updated', data: { object: sub } }
  const paid = { id: 'evt_paid', livemode: true, created: 20, type: 'checkout.session.completed', data: { object: {
    customer: sub.customer, subscription: sub.id, mode: 'subscription', payment_status: 'paid', client_reference_id: 'ws',
  } } }
  await applyStripeEvent(db, update)
  assert.equal(await applyStripeEvent(db, paid), 'reconciled')
  assert.equal(await applyStripeEvent(db, update), 'duplicate')
  assert.equal(await readPlan(db, 'ws'), 'free')
  assert.deepEqual(await db.get('SELECT subscription_status FROM tenant_plans WHERE tenant_id = ?', ['ws']), { subscription_status: 'unpaid' })
  const active = { ...update, id: 'evt_restored', data: { object: { ...sub, status: 'active' } } }
  assert.equal(await applyStripeEvent(db, { ...active, id: 'evt_oldactive', created: 25 }), 'stale')
  assert.equal(await applyStripeEvent(db, { ...active, created: 40 }), 'applied')
  assert.equal(await readPlan(db, 'ws'), 'pro')
})

bothEngines('#2252 conflicting subscription statuses in the checkout second require reconciliation', async ({ db }) => {
  for (const order of [['active', 'incomplete'], ['incomplete', 'active']]) {
    const tenant = order[0]
    const id = 'sub_' + tenant, customer = 'cus_' + tenant
    for (const status of order) {
      await applyStripeEvent(db, { type: 'customer.subscription.updated', id: tenant + status,
        livemode: true, created: 50, data: { object: { id, customer, status, metadata: { tenant_id: tenant } } } })
    }
    const paid = { id: tenant + 'paid', livemode: true, type: 'checkout.session.completed', created: 50,
      data: { object: { customer, client_reference_id: tenant, mode: 'subscription', payment_status: 'paid', subscription: id } } }
    assert.equal(await applyStripeEvent(db, paid, { subscriptionStatus: async () => { throw new Error('unavailable') } }), 'held')
    assert.equal(await readPlan(db, tenant), 'free')
    assert.equal(await applyStripeEvent(db, paid, { subscriptionStatus: async () => 'active' }), 'reconciled')
    assert.equal(await readPlan(db, tenant), 'pro')
    const canceled = { type: 'customer.subscription.deleted', id: tenant + 'end',
      livemode: true, created: 60, data: { object: { id, customer, status: 'canceled' } } }
    assert.equal(await applyStripeEvent(db, canceled), 'applied')
    const unpaid = { ...canceled, type: 'customer.subscription.updated', id: tenant + 'late', data: { object: { id, customer, status: 'unpaid' } } }
    assert.equal(await applyStripeEvent(db, unpaid), 'stale')
    assert.equal(await readPlan(db, tenant), 'free')
  }
})

bothEngines('#2252 a customer shared by legacy workspaces cannot open a billing portal or checkout', async ({ db }) => {
  const before = { ...process.env }
  Object.assign(process.env, config)
  try {
    await db.run("INSERT INTO tenant_plans (tenant_id, stripe_customer_id, checkout_session_id) VALUES ('one', 'cus_shared', 'cs_old'), ('two', 'cus_shared', NULL)")
    let calls = 0
    const request: typeof fetch = async () => {
      calls++
      return Response.json({ url:'https://billing.stripe.com/ambiguous' })
    }
    for (const tenant of ['one','two']) {
      await assert.rejects(createPortalUrl(db, tenant, request), /stripe_customer_conflict/)
      await assert.rejects(createCheckoutUrl(db, tenant, 'test@example.com', request), /stripe_customer_conflict/)
    }
    assert.equal(calls, 0)
  } finally {
    for (const key of Object.keys(config)) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
  }
})

bothEngines('#2252 an older paid retry survives the end of a different subscription and cannot expose a third checkout', async ({ db }) => {
  const before = { ...process.env }
  Object.assign(process.env, config)
  try {
    const metadata = { tenant_id: 'ws', dazl_price: config.STRIPE_PRICE_PRO }
    const paid = (name: string, created: number) => ({ id: 'evt_paid' + name, type: 'checkout.session.completed', created, livemode: true,
      data: { object: { id: 'cs_live_' + name, client_reference_id: 'ws', mode: 'subscription', payment_status: 'paid',
        customer: 'cus_' + name, subscription: 'sub_' + name, metadata } } })
    const first = paid('A', 10), second = paid('B', 20)
    const update = (name: string, created: number, status: string) => ({
      id: 'evt_' + name + created, type: 'customer.subscription.updated', created, livemode: true,
      data: { object: { id: 'sub_' + name, customer: 'cus_' + name, metadata, status } },
    })
    const sub = { id: 'sub_B', customer: 'cus_B', metadata, status: 'active', livemode: true,
      items: { has_more: false, data: [{ price: { id: config.STRIPE_PRICE_PRO } }] } }
    const current = (changes: object = {}) => ({ fetchImpl: async () => Response.json({ ...sub, ...changes }) })
    let posts = 0
    const request: typeof fetch = async (url, options) => {
      if (String(url).includes('/prices/')) return Response.json({
        id: config.STRIPE_PRICE_PRO, livemode: true, active: true, product: { active: true, name: 'dazl Pro' },
        currency: 'usd', unit_amount: 4900, type: 'recurring', billing_scheme: 'per_unit',
        recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
      })
      if (options?.method === 'POST') { posts++; return Response.json({ id: 'cs_live_C', url: 'https://checkout.stripe.com/C' }) }
      assert.equal(String(url), 'https://api.stripe.com/v1/checkout/sessions/cs_live_B')
      // Legacy sessions did not yet have tenant metadata.
      return Response.json({ ...second.data.object, status: 'complete', livemode: true, metadata: {} })
    }
    const checkout = () => createCheckoutUrl(db, 'ws', 'test@example.com', request)
    assert.equal(await applyStripeEvent(db, first), 'applied')
    await assert.rejects(applyStripeEvent(db, second), /stripe_subscription_conflict/)
    assert.equal(await applyStripeEvent(db, update('A', 30, 'canceled')), 'applied')
    await assert.rejects(checkout, /checkout_pending/)
    assert.equal(await applyStripeEvent(db, second, { fetchImpl: async () => { throw new Error('unavailable') } }), 'held')
    for (const bad of [{ status: 'unknown' }, { id: 'sub_other' }, { customer: 'cus_other' }, { livemode: false },
      { metadata: { tenant_id: 'other' } }, { items: { has_more: false, data: [{ price: { id: 'price_other' } }] } }]) {
      assert.equal(await applyStripeEvent(db, second, current(bad)), 'held')
    }
    assert.equal(await readPlan(db, 'ws'), 'free')
    assert.equal(await db.get("SELECT 1 FROM stripe_events WHERE id = 'evt_paidB'"), undefined)
    await assert.rejects(checkout, /checkout_pending/)
    // A status arriving during Stripe I/O must force a fresh read, not be overwritten by the previous one.
    assert.equal(await applyStripeEvent(db, second, { fetchImpl: async () => {
      await applyStripeEvent(db, update('B', 21, 'active'))
      return Response.json(sub)
    } }), 'held')
    assert.equal(await applyStripeEvent(db, second, current({ status: 'unpaid' })), 'reconciled')
    assert.equal(await applyStripeEvent(db, second), 'duplicate')
    assert.equal(await readPlan(db, 'ws'), 'free')
    assert.deepEqual(await db.get("SELECT stripe_customer_id, stripe_subscription_id, subscription_status, checkout_session_id FROM tenant_plans WHERE tenant_id = 'ws'"),
      { stripe_customer_id: 'cus_B', stripe_subscription_id: 'sub_B', subscription_status: 'unpaid', checkout_session_id: null })
    await assert.rejects(checkout, /subscription_exists/)
    // B's own clock now decides. A's later timestamp must not suppress B's recovery.
    assert.equal(await applyStripeEvent(db, update('B', 24, 'active')), 'applied')
    assert.equal(await readPlan(db, 'ws'), 'pro')
    assert.equal(await applyStripeEvent(db, { ...first, id: 'evt_replayA', created: 60 }), 'stale')
    assert.equal(await applyStripeEvent(db, update('A', 61, 'canceled')), 'ignored')
    assert.equal(await readPlan(db, 'ws'), 'pro')
    assert.equal(posts, 0)
  } finally {
    for (const key of Object.keys(config)) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
  }
})

bothEngines('#2252 verified active replacements restore Pro, ended ones release only their own held session', async ({ db }) => {
  const before = process.env.STRIPE_PRICE_PRO
  process.env.STRIPE_PRICE_PRO = config.STRIPE_PRICE_PRO
  try {
    for (const name of ['active', 'canceled', 'incomplete_expired', 'ended_early']) {
      const price = config.STRIPE_PRICE_PRO
      const metadata = { tenant_id: name, dazl_price: price }
      const sub = { id: 'sub_' + name.replaceAll('_', ''), customer: 'cus_' + name, metadata, status: name, livemode: true,
        items: { has_more: false, data: [{ price: { id: price } }] } }
      const evt = { id: 'evt_paid' + name, type: 'checkout.session.completed', created: 20, livemode: true,
        data: { object: { id: 'cs_live_' + name, client_reference_id: name, mode: 'subscription', payment_status: 'paid',
          customer: sub.customer, subscription: sub.id, metadata } } }
      const old = 'sub_old' + name
      await db.run("INSERT INTO tenant_plans (tenant_id, plan, stripe_subscription_id, stripe_customer_id, stripe_event_at) VALUES (?, 'pro', ?, ?, 10)", [name, old, 'cus_old' + name])
      await assert.rejects(applyStripeEvent(db, evt), /stripe_subscription_conflict/)
      await applyStripeEvent(db, { id: 'evt_end' + name, type: 'customer.subscription.deleted', created: 30, livemode: true,
        data: { object: { id: old, customer: 'cus_old' + name, metadata } } })
      if (name === 'ended_early') await applyStripeEvent(db, { id: 'evt_endB', type: 'customer.subscription.deleted', created: 40, livemode: true,
        data: { object: { id: sub.id, customer: sub.customer, metadata } } })
      let reads = 0
      const result = await applyStripeEvent(db, evt, { fetchImpl: async () => { reads++; return Response.json(sub) } })
      assert.equal(reads, name === 'ended_early' ? 0 : 1)
      assert.equal(result, name === 'active' ? 'reconciled' : 'stale')
      assert.equal(await readPlan(db, name), name === 'active' ? 'pro' : 'free')
      assert.deepEqual(await db.get('SELECT stripe_subscription_id, checkout_session_id FROM tenant_plans WHERE tenant_id = ?', [name]),
        { stripe_subscription_id: name === 'active' ? sub.id : old, checkout_session_id: null })
      if (name !== 'active') {
        assert.equal(await applyStripeEvent(db, { ...evt, id: 'evt_retry' + name, created: 50 }), 'stale')
        assert.equal(await readPlan(db, name), 'free')
      }
    }
  } finally {
    if (before === undefined) delete process.env.STRIPE_PRICE_PRO
    else process.env.STRIPE_PRICE_PRO = before
  }
})
