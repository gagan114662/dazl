import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyParity } from './beta-parity.mjs'

const sha = 'a'.repeat(40)
const base = 'https://dazl.ai'
const page = `<main><a href="/">dazl ✳</a> <a href="/app">Open Dazl ↗</a> Plans and pricing Free during beta. No credit card required. Beta access Free With Google: up to 3 free searches. <a href="/app">Get started →</a> What’s included ✓ Find companies Describe who you want to reach and where. Look for changes like a hiring push or a new office. ✓ See why now Read the source behind each lead and see the date when one is available. ✓ Start a conversation Review contact details when available. Edit the email draft and decide whether to send it. Pricing questions Will I be charged when beta ends? + dazl is free during the beta. We don't charge you anything. We'll give at least 30 days' notice by email before any paid plan starts, and nothing will be charged without you choosing a plan. Why does a search show a dollar amount? + Dazl covers the provider cost shown on free searches. Your search budgets and account limits still apply. If you connect your own AI provider, its usage charges are separate. Can I buy more searches? + Payments are not available. There is nothing to buy on this page. Check your plan in the app for your remaining allowance. Still have questions? <a href="mailto:support@dazl.ai">support@dazl.ai</a></main>`
const run = (html = page, mismatch = '', ok = true, status = 200) => verifyParity(base, sha, async url =>
  url.endsWith('/pricing') ? new Response(html, { status }) :
  Response.json({ ok, commit: mismatch && url.startsWith(mismatch) ? 'b'.repeat(40) : sha }))

test('accepts the same healthy build with free pricing', () => run())
test('accepts the empty placeholder in streamed beta pricing', () => run(
  page.replace('With Google: up to 3 free searches.',
    '<!--$?--><template id="B:0"></template>Checking search limits…<!--/$-->') +
  '<div hidden id="S:0">With Google: up to 3 free searches.</div>',
))

test('rejects nonempty, unclosed or self-closing placeholders', async () => {
  for (const marker of [
    '<template id="B:0">Buy a paid plan</template>',
    '<template id="B:0"><span>Buy a paid plan</span></template>',
    '<template id="B:0">',
    '<template id="B:0"/>',
  ]) await assert.rejects(run(page.replace('With Google:', marker + 'With Google:')))
})

test('fails on either stale server, unhealthy status or failed page', async () => {
  for (const origin of [base, 'https://staging.dazl.ai']) await assert.rejects(run(page, origin))
  await assert.rejects(run(page, '', false))
  await assert.rejects(run(page, '', true, 503))
})

test('#2253 rejects a release that changes while pricing parity is checked', async () => {
  for (const changed of [base, 'https://staging.dazl.ai']) {
    let productionPricingRead = false
    await assert.rejects(verifyParity(base, sha, async url => {
      if (url.endsWith('/pricing')) {
        if (url === base + '/pricing') productionPricingRead = true
        return new Response(page)
      }
      const changedCommit = productionPricingRead && url === changed + '/api/health'
      return Response.json({ ok: true, commit: changedCommit ? 'b'.repeat(40) : sha })
    }), { message: 'unhealthy or unexpected revision at ' + changed })
  }
})

test('rejects free terms when the entire pricing section is hidden by an ancestor', async () => {
  for (const attrs of ['class="hidden"', 'inert', 'style="visibility: hidden"']) {
    await assert.rejects(run(`<div ${attrs}>${page}</div>`))
  }
})
test('rejects hidden-only terms, changed target, billing links and paid offers', async () => {
  for (const bad of ['<script>' + page + '</script>', page.replace('30 days', '7 days'), page.replace('/app', '/buy'), page.replace('<main>', '<main hidden>'), page.replace('Payments are not available.', '<span style="display:none">Payments are not available.</span>'), page.replace('</main>', '<a href="https://other.example/">Pay</a></main>'), page.replace('</main>', 'Subscribe for $99/month</main>'), page.replace('</main>', 'Buy a paid plan</main>')]) await assert.rejects(run(bad))
})
