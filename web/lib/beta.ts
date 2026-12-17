// The beta rules the owner fixed on 2026-11-23, as two operator switches and the sentences the app shows while they are off.
// Both switches are OFF unless set to exactly '1'. Pure and dependency-free, so pages, routes and the scheduler read one rule.
//
//   AUTOPILOT_AVAILABLE=1  autopilot may be offered and may run (it still needs AUTOPILOT_ENABLED=1 and no AUTOPILOT_KILL;
//                          lib/outreach/autopilot.ts autopilotAvailable is the one place that reads all three).
//   BILLING_AVAILABLE=1    staging may offer a Stripe test checkout. Live checkout additionally requires explicit production configuration.
import { isStaging } from './staging.ts'

type Env = Record<string, string | undefined>
export const autopilotInBeta = (env: Env = process.env): boolean => env.AUTOPILOT_AVAILABLE === '1'
export const liveBillingConfigured = (env: Env = process.env): boolean =>
  // run-release.sh validates this path. Existing prod slots omit DAZL_ENV.
  (env.DAZL_ENV === 'production' || (env.DAZL_ENV === undefined &&
    /^\/[A-Za-z0-9._/-]+\/dazl-[0-9a-f]{8}-prod$/.test(env.DAZL_RELEASE ?? ''))) &&
  /^https:\/\/dazl\.ai\/?$/.test(env.PUBLIC_BASE_URL ?? '') &&
  /^(sk|rk)_live_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY ?? '') &&
  /^price_[A-Za-z0-9]+$/.test(env.STRIPE_PRICE_PRO ?? '') &&
  /^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_WEBHOOK_SECRET ?? '')

export const liveBillingAvailable = (env: Env = process.env): boolean =>
  env.BILLING_AVAILABLE === '1' && liveBillingConfigured(env)

export const billingAvailable = (env: Env = process.env): boolean =>
  (isStaging(env) && env.BILLING_AVAILABLE === '1') || liveBillingAvailable(env)
export const stripeTestCheckoutConfigured = (env: Env = process.env): boolean =>
  /^(sk|rk)_test_[A-Za-z0-9]+$/.test(env.STRIPE_SECRET_KEY ?? '') &&
  Boolean(env.STRIPE_PRICE_PRO?.trim() && env.STRIPE_WEBHOOK_SECRET?.trim())

export const AUTOPILOT_BETA_TEXT = 'Autopilot is not available during the beta. Every message is reviewed and sent by you.'
export const BILLING_BETA_TEXT = 'dazl is free during the beta. We don\'t charge you anything.'
