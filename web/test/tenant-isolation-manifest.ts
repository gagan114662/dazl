// Tenant isolation coverage for every API route handler (docs/PLATFORM.md step 4). test/tenant-isolation-manifest.test.ts
// fails when a route handler exists that is not listed here, or a listed one no longer exists, so a new route cannot
// ship without being classified.
//
// auth:
//   'public'  - no session by design; `note` names what authenticates the caller instead.
//   'session' - must refuse an unauthenticated caller (proved for every one by tenant-route-unauth-runtime.mts).
// crossTenant (session routes):
//   { covered: <test> } - a two-tenant test calls it as tenant B with tenant A's ids and proves A's data is unchanged
//                          and not returned (path of the test file, relative to test/).
//   'session-scope'     - takes no resource id from the caller: the tenant comes only from the session. Every one is
//                          called as tenant B with tenant A's data seeded (tenant-route-pending-runtime.mts sweep):
//                          nothing of A's comes back and A's rows stay unchanged.
//   'pending'           - takes resource ids from the caller and has no two-tenant test. None left; the manifest test
//                          keeps it at zero.
// role (session routes): the action the handler checks with denied(user, action) before anything else
// (lib/workspaces.ts ACTIONS). 'read' needs no check: every member reads. A handler may check a stricter action in a
// branch (crm POST: configure to save keys). test/tenant-isolation-manifest.test.ts holds every handler to this.
// fresh (session routes that change secrets, billing or members): the handler also calls stale(user), so a session
// that last signed in more than an hour ago must re-authenticate first (docs/design/sessions.md).

import type { Action } from '../lib/workspaces.ts'
export type CrossTenant = { covered: string } | 'session-scope' | 'pending'
export type RouteEntry =
  | { path: string; method: string; auth: 'public'; note: string }
  | { path: string; method: string; auth: 'session'; crossTenant: CrossTenant; role: Action; fresh?: true }


export const ROUTES: RouteEntry[] = [
  { path: 'auth/callback/google', method: 'GET', auth: 'public', note: 'Google OAuth callback: one-time state + PKCE cookie, ID token verified' },
  { path: 'auth/google', method: 'GET', auth: 'public', note: 'starts Google OAuth; no tenant data' },
  { path: 'auth/reset', method: 'POST', auth: 'public', note: 'password reset: one-use hashed expiring token from the emailed link; rate limited per IP; success revokes every session' },
  { path: 'auth/reset/request', method: 'POST', auth: 'public', note: 'forgot password: same answer whether or not the email has an account; rate limited per IP and per email' },
  { path: 'auth/signin', method: 'POST', auth: 'public', note: 'password sign-in; rate limited' },
  { path: 'auth/signout', method: 'POST', auth: 'public', note: "deletes only the caller's own session cookie" },
  { path: 'auth/signup', method: 'POST', auth: 'public', note: 'account creation; rate limited' },
  { path: 'auth/email', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'auth/email', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'read', fresh: true },
  { path: 'auth/email/send-verification', method: 'POST', auth: 'public', note: 'resend confirmation link (#1647): unauthenticated branch answers the same for every well-formed address (same-origin + email), rate limited per IP and per email, mail deferred past the response; the signed-in branch keeps its session send' },
  { path: 'auth/reauth', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'auth/reauth', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/session-routes-runtime.mts' }, role: 'read' },
  { path: 'auth/sessions', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/session-routes-runtime.mts' }, role: 'read' },
  { path: 'auth/sessions', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/session-routes-runtime.mts' }, role: 'read' },
  { path: 'auth/sessions/revoke-all', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/session-routes-runtime.mts' }, role: 'read' },
  { path: 'auth/verify', method: 'POST', auth: 'public', note: 'email verification: one-use hashed expiring token from the emailed link, valid only for the email it was sent to; rate limited per IP' },
  { path: 'billing/checkout', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'billing', fresh: true },
  { path: 'billing/portal', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'billing', fresh: true },

  { path: 'billing/webhook', method: 'POST', auth: 'public', note: 'Stripe signature over the raw body' },
  { path: 'campaigns', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'campaigns/[id]', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'campaigns/[id]', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/play-offer-route-runtime.mts' }, role: 'operate' },
  { path: 'client-errors', method: 'POST', auth: 'public', note: 'browser error reports: same origin, 8 KB, rate limited per IP; writes only a scrubbed error record; tenant from the session cookie, never the body' },
  { path: 'csp-report', method: 'POST', auth: 'public', note: "browser Content-Security-Policy reports (#1672): never cross-origin, 8 KB, rate limited per IP; logs only the directive, the blocked origin and the page's route template; reads no cookie and no tenant data" },
  { path: 'crm', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'read' },
  { path: 'crm', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'operate', fresh: true },
  { path: 'gmail/callback', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'configure' },
  { path: 'gmail/connect', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  { path: 'gmail/disconnect', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  // owner of the configured growth workspace only (DAZL_GROWTH_TENANT_ID); aggregate counts, no ids or emails
  { path: 'growth/funnel', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'billing' },

  { path: 'health', method: 'GET', auth: 'public', note: 'no tenant data' },
  { path: 'health/deep', method: 'GET', auth: 'public', note: 'deep health: check names, fixed reason words, a count of stuck scans and timings only; no tenant or job id, key or error text' },
  { path: 'health/live', method: 'GET', auth: 'public', note: 'liveness: no tenant data, touches no store' },
  { path: 'health/ready', method: 'GET', auth: 'public', note: 'readiness: check names and timings only, no tenant data' },
  { path: 'health/scheduler', method: 'GET', auth: 'public', note: 'scheduler freshness: run state and tenant counts only, no tenant id, name or error text; TinyFish budget platform totals only (#1082)' },
  { path: 'home/ready', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'home/results', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'ready', method: 'GET', auth: 'public', note: 'readiness (same as health/ready): check names and timings only, no tenant data' },
  { path: 'hooks/calcom', method: 'POST', auth: 'public', note: 'per-tenant HMAC signature' },
  { path: 'hooks/first-party', method: 'POST', auth: 'public', note: 'per-tenant HMAC over timestamp + body, replay window, recorded consent config (#390)' },
  { path: 'internal/tick', method: 'POST', auth: 'public', note: 'shared secret, timing-safe compare' },
  { path: 'internal/tinyfish-today', method: 'GET', auth: 'public', note: 'shared secret (as internal/tick), timing-safe compare; per-tenant unit counts, never a tenant id' },
  { path: 'internal/spend-caps', method: 'GET', auth: 'public', note: 'shared secret (as internal/tick), timing-safe compare; #846/#847 spend caps from the environment, simulated in a throwaway in-memory store: no tenant data read, no write, no model call' },
  { path: 'internal/plan-interest', method: 'GET', auth: 'public', note: 'shared secret (as internal/tick), timing-safe compare; GetFoolish/dazl-qa#2 operator read of who asked to hear when plans open (account id, current address, address shown, reason, times), for the one mailing' },
  { path: 'internal/plan-interest', method: 'POST', auth: 'public', note: 'shared secret (as internal/tick), timing-safe compare; GetFoolish/dazl-qa#2 records which accounts were mailed, so nobody is mailed twice' },
  { path: 'internal/usable-check', method: 'GET', auth: 'public', note: 'shared secret (as internal/tick), timing-safe compare; #1176 one run\'s usable-lead count (funnel) and proof-preview status: counts and a status only, never a company, contact or URL; no write, no model call' },
  { path: 'leads/[lead]/confirm', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/confirm', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/domain-review', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/enrich-retry', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/find-contact', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/missing-field', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'leads/[lead]/missing-field', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/work-email', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'leads/[lead]/work-email', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/quarantine', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/quarantine', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/feedback', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'leads/[lead]/feedback', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/feedback', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/brief', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'export' },
  { path: 'leads/[lead]/warm-path', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'leads/[lead]/warm-path', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/[lead]/warm-path', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'leads/evidence', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'leads/export', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'export' },
  { path: 'leads/hiring-feed', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'read' },
  { path: 'leads/hiring-feed', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'operate' },
  { path: 'leads/page-signals', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'leads/evidence-recheck', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'leads/qualify-preview', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'leads/qualify', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/isolation-all-routes-runtime.mts' }, role: 'operate' },
  { path: 'leads/ranking-fixture', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'leads', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'leads/source-metrics', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'leads/play-research', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/play-research-route-runtime.mts' }, role: 'read' },
  { path: 'leads/play-research', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/play-research-route-runtime.mts' }, role: 'operate' },
  { path: 'leads/source-review', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'leads/verification-fixture', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'leads/verification-fixture', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'leads/verification-fixture', method: 'DELETE', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'leads/tech-fixture', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'leads/tech-fixture', method: 'DELETE', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'monitors/[id]', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'read' },
  { path: 'monitors/[id]', method: 'PATCH', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'operate' },
  { path: 'monitors/[id]', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'operate' },
  { path: 'monitors', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'plan-interest', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'read' }, // GetFoolish/dazl-qa#2: the caller's own account and address from the session; nothing in the body names an account (also helpers/plan-interest-route-runtime.mts)
  { path: 'plan-interest', method: 'DELETE', auth: 'session', crossTenant: 'session-scope', role: 'read' }, // "Don't email me": deletes the caller's own sign-up; nothing in the body is read
  { path: 'plays', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/plays-one-source-1471-runtime.mts' }, role: 'read' },
  { path: 'plays/[kind]/[id]/runs', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'read' },
  { path: 'plays/[kind]/[id]/new', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'read' },
  { path: 'plays/[kind]/[id]/run', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'operate' },
  { path: 'preview/[token]/google', method: 'GET', auth: 'public', note: 'continue-with-Google for a preview claim: a validated, live one-time claim token gates the handoff; foreign, expired or unknown tokens redirect, never reach Google, and no input URL is redirected to' },
  { path: 'preview/claim', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'preview/claim', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/preview-claim-route-runtime.mts' }, role: 'read' },
  { path: 'preview/issue', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'preview/issue', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/preview-claim-route-runtime.mts' }, role: 'read' },
  { path: 'monitors', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'onboarding/policy', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'onboarding/policy', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'configure' },
  { path: 'outreach/[id]', method: 'PATCH', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'operate' },
  { path: 'outreach/[id]', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'operate' },
  { path: 'outreach/autopilot', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'outreach/autopilot', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'send' },
  { path: 'outreach/conversion', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'outreach/conversion/export', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'export' },
  { path: 'outreach/followups', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'outreach/inbox', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'outreach/inbox', method: 'POST', auth: 'session', crossTenant: { covered: 'inbox-route.test.ts' }, role: 'operate' },
  { path: 'outreach/inbox/fixture', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'owners' },
  { path: 'outreach/inbox/fixture', method: 'DELETE', auth: 'session', crossTenant: 'session-scope', role: 'owners' },

  { path: 'outreach/polish', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'operate' },
  { path: 'outreach/reopen', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'read' },
  { path: 'outreach/reopen', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'operate' },
  { path: 'outreach/replies', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'outreach/replies', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'send' },
  { path: 'outreach', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'outreach', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'operate' },
  { path: 'outreach/sequences', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'outreach/sequences', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/isolation-all-routes-runtime.mts' }, role: 'send' },
  { path: 'outreach/sequences/fixture', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'send' },
  { path: 'outreach/sequences/fixture', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'send' },
  { path: 'outreach/settings', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'outreach/settings', method: 'PUT', auth: 'session', crossTenant: 'session-scope', role: 'configure' },
  { path: 'outreach/usage', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'replies/[id]', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'replies', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'read' },
  { path: 'replies', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'operate' },
  { path: 'replies/thread-metrics', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'scan/cancel', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'operate' },
  { path: 'scan/commenters/[batch]', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'scan/commenters/[batch]', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'scan/commenters', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'scan/commenters', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'scan/csv/[batch]', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'read' },
  { path: 'scan/csv/[batch]', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-ids-runtime.mts' }, role: 'operate' },
  { path: 'scan/csv', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'scan/icp-from-url', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'scan/icp', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'scan/lookalike', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'scan/filtered-fit', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'scan/jobs', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'scan/latest', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'scan/estimate', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },

  { path: 'scan', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'scan/retry', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-runtime.mts' }, role: 'operate' },
  { path: 'scan/companies', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'scan/companies/export', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/company-export-runtime.mts' }, role: 'export' },
  { path: 'scan/rejected', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'scan/sources', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'scan/status', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'seo/audit', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'seo/audit', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'seo/brief', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'seo/brief', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'seo/indexing', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'seo/indexing', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'seo/newsjack', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'read' },
  { path: 'seo/newsjack', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'operate' },
  { path: 'extension/linkedin', method: 'POST', auth: 'public', note: 'the dazl Connect extension: a bearer pairing code (one-time, 10 min, tenant-bound) or device token (tenant-bound, revoked by Disconnect, re-checked against the pairing member\'s current role on every call); no CORS; rate limited per IP and per workspace' },
  { path: 'tasks/next', method: 'GET', auth: 'public', note: 'the dazl Connect extension (#1122): bearer device token (tenant-bound, revoked by Disconnect, re-checked against the pairing member\'s current role) plus the workspace\'s LinkedIn notice; no CORS; rate limited per IP; serves only the token\'s own tenant\'s queue' },
  { path: 'tasks/complete', method: 'POST', auth: 'public', note: 'the dazl Connect extension (#1122): same bearer device token and notice gate as tasks/next; completes only a task leased to the token\'s own tenant' },
  { path: 'settings/extension', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/extension', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  { path: 'settings/smtp', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/smtp', method: 'PUT', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  { path: 'settings/smtp', method: 'DELETE', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  { path: 'settings/advanced', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/advanced', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  { path: 'settings/advanced', method: 'DELETE', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  { path: 'sources/capabilities', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/calcom', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/calcom', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/isolation-all-routes-runtime.mts' }, role: 'configure', fresh: true },

  { path: 'settings/competitors', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/competitors', method: 'PUT', auth: 'session', crossTenant: 'session-scope', role: 'configure' },
  { path: 'settings/connectors', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'enrich/held', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  // #2591 row 7: a workspace's own files (lib/files/store.ts), off unless DAZL_FILES_ENABLED=1
  { path: 'files', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-files-route-runtime.mts' }, role: 'read' },
  { path: 'files', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'files/[id]', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-files-route-runtime.mts' }, role: 'export' },
  { path: 'files/[id]', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/tenant-files-route-runtime.mts' }, role: 'operate' },
  { path: 'settings/enrichment', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/enrichment', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  { path: 'settings/first-party', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/first-party', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  { path: 'settings/llm-key', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'settings/llm-key', method: 'PUT', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },
  { path: 'settings/llm-key', method: 'DELETE', auth: 'session', crossTenant: 'session-scope', role: 'configure', fresh: true },

  { path: 'settings/memory', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-reads-runtime.mts' }, role: 'read' },
  { path: 'settings/memory', method: 'PUT', auth: 'session', crossTenant: 'session-scope', role: 'configure' },
  { path: 'settings/feedback', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/feedback', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'configure' },
  { path: 'settings/profile', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/profile', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'configure' },
  { path: 'settings/search-market', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'settings/search-market', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'configure' },
  { path: 'track', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/isolation-all-routes-runtime.mts' }, role: 'read' }, // #2326: search views take a scan job id
  { path: 'unsubscribe', method: 'GET', auth: 'public', note: "HMAC token; acts only on the token's own message" },
  { path: 'unsubscribe', method: 'POST', auth: 'public', note: "HMAC token; acts only on the token's own message" },
  { path: 'usage', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'tenant/lifecycle', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'tenant/lifecycle/export', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-lifecycle-routes-runtime.mts' }, role: 'export', fresh: true },
  { path: 'tenant/lifecycle/delete', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'owners', fresh: true },
  { path: 'warm/connections', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'warm/connections', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'warm/connections', method: 'DELETE', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'watch', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'read' },
  { path: 'watch', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/tenant-route-pending-runtime.mts' }, role: 'operate' },
  { path: 'workspace', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'workers', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'workers', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'operate' },
  { path: 'workspace/audit', method: 'GET', auth: 'session', crossTenant: { covered: 'helpers/audit-routes-runtime.mts' }, role: 'members' },
  { path: 'workspace/invitations/accept', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/workspace-members-runtime.mts' }, role: 'read' },
  { path: 'workspace/invitations', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'members' },
  { path: 'workspace/invitations', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'members', fresh: true },
  { path: 'workspace/invitations', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/workspace-members-runtime.mts' }, role: 'members', fresh: true },
  { path: 'workspace/leave', method: 'POST', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'workspace/members', method: 'GET', auth: 'session', crossTenant: 'session-scope', role: 'read' },
  { path: 'workspace/members', method: 'PATCH', auth: 'session', crossTenant: { covered: 'helpers/workspace-members-runtime.mts' }, role: 'members', fresh: true },
  { path: 'workspace/members', method: 'DELETE', auth: 'session', crossTenant: { covered: 'helpers/workspace-members-runtime.mts' }, role: 'members', fresh: true },
  { path: 'workspace/switch', method: 'POST', auth: 'session', crossTenant: { covered: 'helpers/workspace-members-runtime.mts' }, role: 'read' },
]

// Fixture handlers stay part of the authorization sweep even though only the staging build routes to them.
export function routeFile(path: string): string {
  return STAGING_FIXTURE_ROUTES.has(path) ? 'route.staging.ts' : 'route.ts'
}

const STAGING_FIXTURE_ROUTES = new Set([
  'leads/ranking-fixture', 'leads/tech-fixture', 'leads/verification-fixture', 'outreach/inbox/fixture', 'outreach/sequences/fixture',
])

// #830: every route that takes the id of a tenant-owned thing from the caller (path, query string or JSON body), as
// 'METHOD /api/path'. test/isolation-all-routes.test.ts calls each one as tenant B with tenant A's id and demands a 404/403
// refusal (an empty 204 for opaque search receipts) with A's rows byte-unchanged, then the same call as A.
// `undriven`: that sweep cannot call it, and why; the
// test named there covers it instead.
export const ID_ROUTES: { route: string; undriven?: string }[] = [
  ...[
    'GET /api/campaigns/[id]', 'POST /api/campaigns/[id]',
    'POST /api/leads/[lead]/confirm', 'DELETE /api/leads/[lead]/confirm', 'POST /api/leads/[lead]/domain-review', 'POST /api/leads/[lead]/enrich-retry',
    'GET /api/leads/[lead]/feedback', 'POST /api/leads/[lead]/feedback', 'DELETE /api/leads/[lead]/feedback', 'POST /api/leads/[lead]/find-contact',
    'GET /api/leads/[lead]/missing-field', 'POST /api/leads/[lead]/missing-field',
    'POST /api/leads/[lead]/quarantine', 'DELETE /api/leads/[lead]/quarantine',
    'GET /api/leads/[lead]/brief',
    'GET /api/files/[id]', 'DELETE /api/files/[id]',
    'GET /api/leads/[lead]/warm-path', 'POST /api/leads/[lead]/warm-path', 'DELETE /api/leads/[lead]/warm-path',
    'GET /api/leads/[lead]/work-email', 'POST /api/leads/[lead]/work-email',
    'GET /api/monitors/[id]', 'PATCH /api/monitors/[id]', 'DELETE /api/monitors/[id]', 'PATCH /api/outreach/[id]', 'POST /api/outreach/[id]',
    'GET /api/plays/[kind]/[id]/new', 'POST /api/plays/[kind]/[id]/run', 'GET /api/plays/[kind]/[id]/runs', 'POST /api/replies/[id]',
    'GET /api/scan/commenters/[batch]', 'DELETE /api/scan/commenters/[batch]', 'GET /api/scan/csv/[batch]', 'POST /api/scan/csv/[batch]',
    'GET /api/leads', 'GET /api/leads/export', 'GET /api/leads/evidence', 'GET /api/leads/evidence-recheck', 'GET /api/leads/page-signals', 'GET /api/leads/qualify-preview',
    'GET /api/leads/hiring-feed', 'GET /api/leads/play-research', 'GET /api/scan/status', 'GET /api/scan/rejected', 'GET /api/scan/filtered-fit', 'GET /api/scan/companies', 'GET /api/scan/companies/export', 'GET /api/outreach/inbox',
    'POST /api/crm', 'POST /api/leads/hiring-feed', 'POST /api/leads/play-research', 'POST /api/leads/qualify', 'POST /api/outreach', 'POST /api/outreach/inbox',
    'POST /api/outreach/polish', 'POST /api/outreach/reopen', 'POST /api/outreach/sequences', 'POST /api/replies', 'POST /api/scan/cancel', 'POST /api/seo/newsjack',
    'POST /api/track', 'POST /api/watch', 'POST /api/settings/calcom', 'POST /api/preview/issue', 'DELETE /api/auth/sessions', 'DELETE /api/workspace/invitations',
    'PATCH /api/workspace/members', 'DELETE /api/workspace/members',
    'POST /api/tasks/complete', // not a session route: the extension's device token names the workspace
  ].map(route => ({ route })),
  { route: 'POST /api/workspace/switch', undriven: 'reads the session cookie through next/headers, which needs a request scope: helpers/workspace-members-runtime.mts' },
]
