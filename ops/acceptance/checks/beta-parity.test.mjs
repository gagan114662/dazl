import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyParity } from './beta-parity.mjs'

const sha = 'a'.repeat(40)
const base = 'https://dazl.ai'
const page = 'Free during beta. No credit card required. Payments are not available. at least 30 days&#x27; notice by email <a href="/app">Get started</a>'
const run = (html = page, mismatch = '', ok = true, status = 200) => verifyParity(base, sha, async url =>
  url.endsWith('/pricing') ? new Response(html, { status }) :
  Response.json({ ok, commit: mismatch && url.startsWith(mismatch) ? 'b'.repeat(40) : sha }))

test('accepts the same healthy build with free pricing', () => run())
test('fails on either stale server, unhealthy status or failed page', async () => {
  for (const origin of [base, 'https://staging.dazl.ai']) await assert.rejects(run(page, origin))
  await assert.rejects(run(page, '', false))
  await assert.rejects(run(page, '', true, 503))
})
test('rejects hidden-only terms, changed target, billing links and paid offers', async () => {
  for (const bad of ['<script>' + page + '</script>', page.replace('30 days', '7 days'), page.replace('/app', '/buy'), page + '<a href="https://checkout.stripe.com/">Pay</a>', page + 'Upgrade to Pro']) await assert.rejects(run(bad))
})
