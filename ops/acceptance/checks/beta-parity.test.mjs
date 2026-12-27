import { test } from 'node:test'
import assert from 'node:assert/strict'
import { verifyParity } from './beta-parity.mjs'

const sha = 'a'.repeat(40)
const base = 'https://dazl.ai'
const page = `<main><a href="/">dazl ✳</a> <a href="/app">Open Dazl ↗</a> Plans and pricing Free during beta. No credit card required. No subscription Free beta Find companies that match who you want to reach. Check each lead’s source and see the date when available. Review contact details when available. Edit drafts and decide what to send. With Google: up to 3 free searches. <a href="/sign-up">Create a free account →</a> Pricing questions Will I be charged automatically? + dazl is free during the beta. We don't charge you anything. We'll give at least 30 days' notice by email before any paid plan starts, and nothing will be charged without you choosing a plan. Why does a free search show a cost? + Dazl covers the provider cost of free searches. The app can show a recorded cost or a spending limit. Neither is a charge to you. Search and spending limits still apply. If you use an AI provider already connected to your workspace, that provider bills you separately. Can I buy more searches? + Payments are not available. See your remaining free searches in Settings under Plan. Still have questions? <a href="mailto:support@dazl.ai">support@dazl.ai</a></main>`
const entry = (url, location = '/sign-in') => {
  if (url.endsWith('/app')) return new Response(null, { status: 307, headers: { location } })
  if (new URL(url).pathname === '/sign-in') return new Response('Sign in')
}
const pricingFor = (url, staging = page) => new URL(url).origin === base ? render(true) : staging
const run = (html = page, mismatch = '', ok = true, status = 200) => verifyParity(base, sha, async url =>
  entry(url) ?? (url.endsWith('/pricing') ? new Response(pricingFor(url, html), { status }) :
  Response.json({ ok, commit: mismatch && url.startsWith(mismatch) ? 'b'.repeat(40) : sha })))

test('accepts legacy free beta terms on staging alongside optional Pro on production', () => run())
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

test('#2253 checks the signed-out beta entry on both origins', async () => {
  const seen = []
  await verifyParity(base, sha, async (url, options) => {
    if (url.endsWith('/app')) {
      assert.equal(options.redirect, 'manual')
      assert.equal(options.credentials, 'omit')
      assert.equal(new Headers(options.headers).has('cookie'), false)
      seen.push(url)
    }
    if (new URL(url).pathname === '/sign-in') seen.push(url)
    if (url.endsWith('/pricing')) return new Response(pricingFor(url))
    // The production smoke expects an HTTP 307. Older deployed checks recorded a `next=/app` parameter.
    const origin = new URL(url).origin
    return entry(url, origin === base ? base + '/sign-in?next=%2Fapp' : '/sign-in') ?? Response.json({ ok: true, commit: sha })
  })
  assert.deepEqual(seen, ['https://staging.dazl.ai/app', 'https://staging.dazl.ai/sign-in', base + '/app', base + '/sign-in?next=%2Fapp'])
})

test('#2253 rejects a broken entry even when both revisions and pricing match', async () => {
  const staging = 'https://staging.dazl.ai'
  for (const [path, response, message] of [
    ['/app', () => new Response('App entry unavailable', { status: 503 }), /sign-in redirect/],
    ['/app', () => new Response('Search'), /sign-in redirect/],
    ['/app', () => entry(staging + '/app', '/sign-up'), /sign-in destination/],
    ['/app', () => entry(staging + '/app', base + '/sign-in'), /sign-in destination/],
    ['/app', () => new Response(null, { status: 307 }), /sign-in destination/],
    ['/sign-in', () => new Response('Unavailable', { status: 503 }), /unexpected HTTP status/],
  ]) {
    await assert.rejects(verifyParity(base, sha, async url => {
      if (url === staging + path) return response()
      if (url.endsWith('/pricing')) return new Response(pricingFor(url))
      return entry(url) ?? Response.json({ ok: true, commit: sha })
    }), message)
  }
})

test('#2253 rejects a release that changes while pricing parity is checked', async () => {
  for (const changed of [base, 'https://staging.dazl.ai']) {
    let productionPricingRead = false
    await assert.rejects(verifyParity(base, sha, async url => {
      if (url.endsWith('/pricing')) {
        if (url === base + '/pricing') productionPricingRead = true
        return new Response(pricingFor(url))
      }
      const publicEntry = entry(url)
      if (publicEntry) return publicEntry
      const changedCommit = productionPricingRead && url === changed + '/api/health'
      return Response.json({ ok: true, commit: changedCommit ? 'b'.repeat(40) : sha })
    }), { message: `unhealthy or unexpected revision at ${changed}: serves commit "${'b'.repeat(40)}", expected ${sha}` })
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

const newTerms = "The beta plan stays free unless you choose to subscribe. We’ll give at least 30 days' notice by email before ending free beta access. Your account will never switch to a paid plan automatically."
const freeAnswer = 'Payments are not available. See your remaining free searches in Settings under Plan.'
// With the production Pro offer, a subscription adds no free searches under the current configuration.
const offer = '<section><p>Optional upgrade</p><h2>Pro · US$<!-- -->49<!-- --> per month</h2><div><p>Import people who comment on posts.</p><p>Dazl still pays for your free searches. Pro doesn’t add more.</p><p>To search without a monthly count limit or import domains in bulk, you need an eligible AI provider already connected to your workspace.</p><p>Your provider bills you separately. Spending limits still apply. You can’t add a new key.</p><p>Renews monthly until canceled. You can stay on Free.</p></div><a href="/app/billing">Review Pro in Dazl <span aria-hidden="true">→</span></a></section>'
const proAnswer = 'No. Pro does not increase your free search allowance. <a href="/app/billing">Review the optional Pro plan</a>'
const beta = page.replace(/dazl is free during the beta\..*?choosing a plan\./, newTerms)
const compare = (production, staging = beta) => verifyParity(base, sha, async url =>
  entry(url) ?? (url.endsWith('/pricing') ? new Response(url.startsWith(base + '/') ? production : staging) :
    Response.json({ok:true, commit:sha})))
const render = live => beta.replace('Pricing questions', (live ? offer + ' ' : '') + 'Pricing questions')
  .replace(freeAnswer, live ? proAnswer : freeAnswer)

function stream(live) {
  const slot = (id, fallback = '') => `<!--$?--><template id="B:${id}"></template>${fallback}<!--/$-->`
  const chunk = (id, contents) => `<div hidden id="S:${id}">${contents}</div><script>$RC("B:${id}","S:${id}")</script>`
  return beta.replace('With Google: up to 3 free searches.', slot(0, 'Checking search limits…'))
    .replace('Pricing questions', slot(1) + ' Pricing questions').replace(freeAnswer, slot(2))
    + chunk(0, 'With Google: up to 3 free searches. With email: 1 free search.')
    + chunk(1, live ? offer : '') + chunk(2, live ? proAnswer : freeAnswer)
}

test('#2252 production requires optional monthly Pro and staging requires free-only pricing', async () => {
  await assert.rejects(compare(page), /unexpected public pricing at https:\/\/dazl/)
  for (const response of [render, stream]) {
    await assert.rejects(compare(response(false), response(false)), /unexpected public pricing at https:\/\/dazl/)
    await compare(response(true), response(false))
    await assert.rejects(compare(response(true), response(true)), /unexpected public pricing at https:\/\/staging/)
  }
})

test('#1601 the free-account action must open sign-up instead of the signed-in workspace', async () => {
  const free = render(false)
  const pro = render(true)
  await compare(pro, free)
  const wrongDestination = html => html.replace('href="/sign-up">Create a free account', 'href="/app">Create a free account')
  await assert.rejects(compare(pro, wrongDestination(free)), /unexpected public pricing at https:\/\/staging/)
  await assert.rejects(compare(wrongDestination(pro), free), /unexpected public pricing at https:\/\/dazl/)
})

test('#1601 separates creating a free account from waitlisted search access beside the action', async () => {
  const notice = 'You can create a free account now. New accounts join the waitlist for search access.'
  const page = render(true).replace('With Google: up to 3 free searches.', notice)
  await compare(page)
  const moved = page.replace(`${notice} `, '').replace('Free beta ', `Free beta ${notice} `)
  const unclear = page.replace(notice, 'While dazl is in testing, searches are limited to a few early accounts. New accounts join the waiting list.')
  for (const html of [moved, unclear]) await assert.rejects(compare(html), /unexpected public pricing at https:\/\/dazl/)
})

test('#2252 require the exact Pro price, terms and app destinations, even in streamed pages', async () => {
  for (const response of [render(true), stream(true)]) {
    for (const invalid of [
      response.replace('49', '99'), response.replace('per month', 'per week'),
      response.replace('30 days', '7 days'), response.replace('never switch', 'switch'),
      response.replace('You can stay on Free.', ''),
      response.replace('Renews monthly until canceled.', ''), response.replace('Spending limits still apply.', ''),
      response.replace('an eligible AI provider already connected to your workspace', 'your own AI key already on file'),
      response.replace('already connected to your workspace', 'available after upgrading'),
      response.replace('Your provider bills you separately.', ''),
      response.replace('Pro doesn’t add more.', ''), response.replace('You can’t add a new key.', ''),
      response.replace('No. Pro does not increase your free search allowance.', ''),
      response.replace(offer, ''), response.replace(proAnswer, freeAnswer),
      response.replace('/app/billing', 'https://other.example'), response.replace('/app/billing">Review the optional', '/pay">Review the optional'),
      response.replace('Review Pro in Dazl <span aria-hidden="true">→</span></a>', '</a>Review Pro in Dazl'),
      response.replace('<section>', '<section inert>'), response.replace('<section>', '<section><button>Buy</button>'),
    ]) await assert.rejects(compare(invalid), /unexpected public pricing at https:\/\/dazl/)
  }
})

// Intent: a production acceptance run failed with no reason in its log; the failure now names the checker's own.
test('#2253 a refused page names the checker reason in the failure', async () => {
  await assert.rejects(compare(render(false), render(false)),
    /unexpected public pricing at https:\/\/dazl\.ai: pricing text or destinations changed$/m)
  await assert.rejects(compare(stream(true).replace('$RC("B:1","S:1")', '')),
    /unexpected public pricing at https:\/\/dazl\.ai: unexpected pricing markup$/m)
})

test('#2253 a missing or mismatched offer boundary cannot be filled by hidden terms elsewhere', async () => {
  const response = stream(true)
  for (const invalid of [
    response.replace('$RC("B:1","S:1")', ''),
    response.replace('$RC("B:2","S:2")', '$RC("B:1","S:2")'),
    response.replace('id="B:1"', 'id="B:2"'),
    response.replace('<div hidden id="S:2">', '<template><div hidden id="S:2">') + '</template>',
    response.replace('<div hidden id="S:2">', '<!--<div hidden id="S:2">') + '-->',
    response.replace('With Google: up to 3 free searches.', 'Subscribe to continue.'),
  ]) await assert.rejects(compare(invalid))
})

// Intent (task goal): "the same check list run on staging first": with staging as the base, only staging is read and it stays free-only.
const stagingOnly = (pricing, seen = []) => verifyParity('https://staging.dazl.ai', sha, async url => {
  seen.push(new URL(url).origin)
  return entry(url) ?? (url.endsWith('/pricing') ? new Response(pricing) : Response.json({ ok: true, commit: sha }))
})
test('before the switch the release is checked on staging alone', async () => {
  const seen = []
  await stagingOnly(page, seen)
  assert.deepEqual([...new Set(seen)], ['https://staging.dazl.ai'])
})
test('before the switch a staging page that offers Pro is refused', async () => {
  await assert.rejects(stagingOnly(render(true)), /unexpected public pricing at https:\/\/staging\.dazl\.ai/)
})
