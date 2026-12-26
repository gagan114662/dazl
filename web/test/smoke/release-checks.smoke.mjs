// The checks a deploy must pass, run on this build before it is merged. NOT part of `npm test`; run after a build:
//   npm run test:smoke:release-checks              the production build, as dazl.ai serves it
//   npm run test:smoke:release-checks -- staging   the staging build (DAZL_ENV=staging at build time), as staging.dazl.ai serves it
// They are two builds with different pages, so release-gate.yml runs the first in `browser` and the second in `package-staging`.
// Sixteen deploys to Dec 26 failed here, after the code was on main: a page's wording or script policy had changed and the check that
// reads it had not, or the check could not start its browser. These are the deploy's own scripts, not copies:
// - ops/acceptance/checks/beta-parity.mjs (the pricing page, sign-in redirect, health);
// - ops/prod/check-hydration.mjs (React attached to the sign-up and sign-in forms) in a real browser.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { root, startServer } from './harness.mjs'
import { verifyParity } from '../../../ops/acceptance/checks/beta-parity.mjs'

const STAGING = 'https://staging.dazl.ai', PROD = 'https://dazl.ai'
const commit = readFileSync(path.join(root, '.build-commit'), 'utf8').trim()
const fence = path.join(root, 'test/helpers/net-fence.ts')
// dazl.ai's settings in shape only (live billing on, free searches funded): every value is made here, and the fence stops the server
// from reaching Stripe or a model.
const live = {
  NODE_OPTIONS: `--experimental-strip-types --import ${fence} --import ${path.join(root, 'test/smoke/stripe-test-env.mjs')}`,
  SMOKE_STRIPE_SK: ['sk', 'live', 'smoke' + randomBytes(6).toString('hex')].join('_'), SMOKE_STRIPE_WHSEC: 'whsec_' + randomBytes(12).toString('hex'),
  STRIPE_PRICE_PRO: 'price_smoke', BILLING_AVAILABLE: '1', DAZL_ENV: 'production', PUBLIC_BASE_URL: 'https://dazl.ai',
  SMOKE_OPERATOR: 'smoke', DAZL_TRIAL_SCAN_RESERVE_USD: '1', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '1', DAZL_TRIAL_GLOBAL_DAILY_USD: '1',
}

// The check knows only the two public addresses, so each is answered by the local server that stands in for it.
const through = servers => async (url, options) => {
  const asked = new URL(url), { base } = servers[asked.origin]
  const res = await fetch(base + asked.pathname + asked.search, options)
  const location = res.headers.get('location')
  if (!location) return res
  const headers = new Headers(res.headers)
  headers.set('location', location.replace(base, asked.origin))
  return new Response(res.body, { status: res.status, headers })
}

const mode = process.argv[2] ?? 'production'
assert.ok(['production', 'staging'].includes(mode), `not a build: ${mode}`)
const started = []
try {
  let server
  if (mode === 'staging') {
    server = await startServer({ env: { DAZL_ENV: 'staging', PUBLIC_BASE_URL: STAGING } }); started.push(server)
    await verifyParity(STAGING, commit, through({ [STAGING]: server }))
    // The check can fail: another page's text in place of the pricing page is refused.
    const swapped = through({ [STAGING]: server })
    await assert.rejects(verifyParity(STAGING, commit, (url, o) => swapped(String(url).replace('/pricing', '/sign-in'), o)), /unexpected public pricing/)
  } else {
    server = await startServer({ env: live }); started.push(server)
    // For dazl.ai the check also asks staging. Here that is this build without live billing; the real staging build has its own run.
    const beside = await startServer(); started.push(beside)
    await verifyParity(PROD, commit, through({ [STAGING]: beside, [PROD]: server }))
    const swapped = through({ [STAGING]: beside, [PROD]: beside })
    await assert.rejects(verifyParity(PROD, commit, swapped), /unexpected public pricing at https:\/\/dazl\.ai/)
  }
  console.log(`ok   the ${mode} deploy check passes on this build, and refuses a changed pricing page`)
  const hydrated = spawnSync(process.execPath, [path.join(root, '../ops/prod/check-hydration.mjs'), server.base], { encoding: 'utf8', timeout: 150_000 })
  assert.equal(hydrated.status, 0, `${hydrated.stdout}${hydrated.stderr}`)
  console.log('ok   the sign-up and sign-in forms work in a real browser')
} finally { for (const s of started) s.stop() }
