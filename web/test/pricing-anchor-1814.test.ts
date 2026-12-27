import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// #1814: a route that sends the visitor to the homepage's pricing block must land on it. A redirect to a fragment the
// homepage does not render lands on the top of the page instead, so both halves are held here: the redirect's target,
// and the one element on the homepage that carries that id around the pricing copy.
// /pricing itself redirected here until 1b84be2f / 06caf3e3 ("add plain beta pricing and a menu link without live
// payments"), which gave it its own page, linked from the app menu and Billing. /plans is the route that still sends the
// visitor to the homepage block, so the redirect half is held on it; the last test holds /pricing to its own page.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

const redirectTarget = () => {
  const m = /redirect\(\s*'([^']+)'\s*\)/.exec(read('../app/plans/page.tsx'))
  assert.ok(m, '/plans redirects instead of rendering its own page')
  return m![1]
}

test('#1814 /plans sends the visitor to the homepage pricing block', () => {
  assert.equal(redirectTarget(), '/#pricing')
})

test('#1814 the homepage renders exactly one element with the id the redirect points at', () => {
  const fragment = /^\/#([A-Za-z0-9_-]+)$/.exec(redirectTarget())
  assert.ok(fragment, 'the redirect target is a fragment on the homepage')
  const id = fragment![1]

  const page = read('../app/page.tsx')
  const anchors = [...page.matchAll(new RegExp(`id="${id}"`, 'g'))]
  assert.equal(anchors.length, 1, `the homepage renders exactly one id="${id}"`)
})

test('#1814 that anchor sits on a <section> that holds the pricing copy', () => {
  const id = /^\/#([A-Za-z0-9_-]+)$/.exec(redirectTarget())![1]
  const page = read('../app/page.tsx')
  const at = page.indexOf(`id="${id}"`)
  const block = page.slice(page.lastIndexOf('<section', at), page.indexOf('</section>', at))

  assert.match(block, new RegExp(`<section id="${id}"`), `the anchor is the section's own id, not a child's`)
  assert.match(block, /Free during the beta/, 'the section holds the pricing heading')
  assert.match(block, /data-testid="free-beta-card"/, 'the section holds the pricing card')
})

test('#1814 and #1601: public pricing has a free sign-up link and no checkout path', () => {
  const page = read('../app/pricing/page.tsx')
  assert.doesNotMatch(page, /\bredirect\(/, '/pricing is a page, not a redirect')
  assert.match(page, /<h1[^>]*>Plans and pricing<\/h1>/)
  assert.match(page, /Free during beta\. No credit card required\./)
  assert.match(page, /if \(!liveBillingAvailable\(\)\) return compact \? 'Payments are not available\. See your remaining free searches in Settings under Plan\.' : null/)
  assert.match(page, /<Link href="\/sign-up"[^>]*>Create a free account/)
  assert.doesNotMatch(page, /checkout|stripe/i, 'no payment path on the page')
})

test('pricing connects the homepage, live allowance, beta terms and workspace usage', () => {
  const home = read('../app/page.tsx')
  const pricing = read('../app/pricing/page.tsx')
  const billing = read('../app/app/billing/page.tsx')
  assert.ok(home.slice(home.indexOf('id="pricing"'), home.indexOf('<footer')).includes('href="/pricing"'))
  assert.ok(pricing.includes('<PricingAllowance />'))
  assert.ok(pricing.includes("readPublicTrialAllowance() || 'Free searches are currently unavailable.'"))
  assert.ok(!read('./smoke/preview.mjs').includes("'/pricing': '/'"))
  assert.ok(pricing.includes('{FREE_BETA_TERMS}'))
  assert.ok(pricing.includes('href="/app"'))
  assert.match(pricing, /PLAN_PRICE_USD_MONTHLY\.pro/)
  assert.ok(pricing.includes('href="/app/billing"'))
  assert.doesNotMatch(pricing, /\$49|api\/billing\/checkout/)
  assert.ok(billing.includes('<PlanPanel billingAvailable={false} />'))
})
