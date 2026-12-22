// The beta rules the owner fixed on 2026-11-23, as two operator switches and the sentences the app shows while they are off.
// Both switches are OFF unless set to exactly '1'. Pure and dependency-free, so pages, routes and the scheduler read one rule.
//
//   AUTOPILOT_AVAILABLE=1  autopilot may be offered and may run (it still needs AUTOPILOT_ENABLED=1 and no AUTOPILOT_KILL;
//                          autopilotAvailable below is the one place that reads all three).
//   BILLING_AVAILABLE=1    staging may offer a Stripe test checkout. Live checkout additionally requires explicit production configuration.
import { isStaging } from './staging.ts'

type Env = Record<string, string | undefined>
export const autopilotInBeta = (env: Env = process.env): boolean => env.AUTOPILOT_AVAILABLE === '1'
// The ONE place that decides whether autopilot may be offered, turned on or run (re-exported by lib/outreach/autopilot.ts).
// Here, dependency-free, so the workspace notices (lib/ops/workspace-stalls.ts) read the same rule as the workers.
export const autopilotAvailable = (env: Env = process.env): boolean => env.AUTOPILOT_ENABLED === '1' && env.AUTOPILOT_KILL !== '1' && autopilotInBeta(env)

// run-release.sh validates DAZL_RELEASE. Existing production slots omit DAZL_ENV.
// A contradictory explicit environment must never turn a production slot into a sandbox.
const isBillingProduction = (env: Env): boolean =>
  env.DAZL_ENV === 'production' || /^\/[A-Za-z0-9._/-]+\/dazl-[0-9a-f]{8}-prod$/.test(env.DAZL_RELEASE ?? '')
export const requiresLiveBilling = (env: Env = process.env): boolean =>
  isBillingProduction(env) || /^(sk|rk)_live_/.test(env.STRIPE_SECRET_KEY ?? '')
export const liveBillingConfigured = (env: Env = process.env): boolean =>
  isBillingProduction(env) && (env.DAZL_ENV === undefined || env.DAZL_ENV === 'production') &&
  /^https:\/\/dazl\.ai\/?$/.test(env.PUBLIC_BASE_URL ?? '') &&
  /^(sk|rk)_live_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY ?? '') &&
  /^price_[A-Za-z0-9]+$/.test(env.STRIPE_PRICE_PRO ?? '') &&
  /^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_WEBHOOK_SECRET ?? '')

export const liveBillingAvailable = (env: Env = process.env): boolean =>
  env.BILLING_AVAILABLE === '1' && liveBillingConfigured(env)

export const billingAvailable = (env: Env = process.env): boolean =>
  (isStaging(env) && !isBillingProduction(env) && env.BILLING_AVAILABLE === '1') || liveBillingAvailable(env)
export const stripeTestCheckoutConfigured = (env: Env = process.env): boolean =>
  !isBillingProduction(env) && /^(sk|rk)_test_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY ?? '') &&
  Boolean(env.STRIPE_PRICE_PRO?.trim() && env.STRIPE_WEBHOOK_SECRET?.trim())

export const AUTOPILOT_BETA_TEXT = 'Autopilot is not available during the beta. Every message is reviewed and sent by you.'
export const BILLING_BETA_TEXT = 'dazl is free during the beta. We don\'t charge you anything.'
