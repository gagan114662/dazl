// #404: Dazl's own acquisition funnel from recorded events, on synthetic cohorts only (made-up accounts and addresses;
// nothing is sent, charged or fetched). Runs on SQLite, and on Postgres when DAZL_TEST_PG_URL is set (CI).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Db, Param } from '../lib/db/client.ts'
import { record } from '../lib/audit.ts'
import { markUseful, undoUseful } from '../lib/scan/feedback.ts'
import { applyStripeEvent } from '../lib/billing/stripe.ts'
import { ACTIVATION_DAYS, jsonUsage, MAX_CALL_TOKENS, priceModelRows, REPEAT_DAYS, RETENTION_DAYS, funnelReport, syntheticEmail, usageOf } from '../lib/growth/funnel.ts'
import { bothEngines } from './helpers/engines.ts'

const DAY = 86400
const T0 = Date.UTC(2026, 5, 1) / 1000 // 2026-06-01
const NOW = T0 + 200 * DAY
const G = 'growth-ws' // dazl's own growth workspace (a personal workspace: its id is the founder's users.id)

bothEngines('#2254 private Codex workspaces cannot earn signup, activation or paid conversion credit', async ({ db }) => {
  await user(db, 'tester', 'private@fixture.co', T0)
  await user(db, 'customer', 'reader@fixture.co', T0)
  await member(db, 'operator-team', 'tester', 'owner')
  await play(db, 'operator-team', T0 + DAY, { verified: 1, usable: 1 })
  await plan(db, 'operator-team', T0 + DAY, 'billing.plan_changed', { plan: 'pro' })
  await play(db, 'customer', T0 + DAY, { verified: 1, usable: 1 })
  const report = (ids: string) => funnelReport(db, G, { now: NOW, env: { DAZL_ENV: 'production', DAZL_CHATGPT_TEST_USERS: ids } })
  const team = await report(' operator-team ')
  assert.equal(team.excluded.internal_accounts, 1)
  assert.equal(team.totals.signups, 1)
  assert.equal(team.totals.observed_activations, 1)
  assert.equal(team.totals.paid, 0)
  const personal = await report('customer')
  assert.equal(personal.totals.signups, 1)
  assert.equal(personal.totals.paid, 1)
  for (const invalid of ['*', 'customer,*', 'customer,a,b,c']) {
    assert.equal((await report(invalid)).totals.signups, 2)
  }
  await member(db, 'operator-team', 'customer', 'admin')
  const shared = await report('operator-team')
  assert.equal(shared.excluded.internal_accounts, 0)
  assert.equal(shared.totals.signups, 2)
  assert.equal(shared.totals.observed_activations, 2)
})

bothEngines('#2254 counts one recorded draft decision per eligible owner in their own workspace', async ({ db }) => {
  const names = ['approved', 'skipped', 'test-draft', 'denied', 'outside-window', 'promoted', 'legacy', 'immature']
  for (const name of names) {
    const signup = name === 'immature' ? NOW - DAY : name === 'approved' ? T0 - DAY : T0
    await user(db, name, `${name}@dazl-fixture.co`, signup)
  }
  await member(db, 'team', 'approved', 'owner')
  const auditDraft = async (actor: string, tenant: string, action: string, at: number, o: { test?: boolean; decision?: 'allowed' | 'denied'; role?: 'operator' | 'owner' | null } = {}) => {
    const id = `draft-${++seq}`
    await db.run("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, test, created_at) VALUES (?, ?, ?, 'buyer@fixture.test', 'Synthetic draft', 'A short synthetic first touch body.', ?, ?)",
      [id, tenant, `lead-${id}`, o.test ? 1 : 0, at])
    await record(db, { tenantId: tenant, actorId: actor, action: `outreach.${action}`, resourceType: 'message', resourceId: id, decision: o.decision, summary: o.role === null ? {} : { actor_role: o.role ?? 'owner' } }, at)
  }
  await auditDraft('approved', 'team', 'approve_copy', T0)
  await auditDraft('approved', 'team', 'approve', T0 + DAY)
  await auditDraft('skipped', 'skipped', 'skip', T0 + ACTIVATION_DAYS * DAY)
  await auditDraft('test-draft', 'test-draft', 'approve', T0 + DAY, { test: true })
  await auditDraft('denied', 'denied', 'approve', T0 + DAY, { decision: 'denied' })
  await auditDraft('outside-window', 'outside-window', 'approve', T0 - 1)
  await auditDraft('outside-window', 'outside-window', 'approve', T0 + ACTIVATION_DAYS * DAY + 1)
  await auditDraft('promoted', 'team', 'approve', T0 + DAY, { role: 'operator' })
  await auditDraft('legacy', 'legacy', 'approve', T0 + DAY, { role: null })
  await auditDraft('immature', 'immature', 'approve', NOW - 1)
  await db.run("UPDATE memberships SET role = 'operator' WHERE tenant_id = 'team' AND member_id = 'approved'")
  await member(db, 'team', 'promoted', 'owner')
  const report = await funnelReport(db, G, { now: NOW, env: { DAZL_ENV: 'production' } })
  assert.deepEqual(report.totals.first_draft_decision, { eligible: 7, count: 2, rate: 2 / 7 })
  assert.deepEqual(report.cohorts[0].first_draft_decision, { eligible: 1, count: 1, rate: 1 })
  assert.deepEqual(report.cohorts[1].first_draft_decision, { eligible: 6, count: 1, rate: 1 / 6 })
  // One decision survives demotion and the other skipped at the cohort boundary.
  // Without event-time roles, the newly promoted owner and legacy event could be counted.
  await db.run("DELETE FROM memberships WHERE tenant_id = 'team' AND member_id = 'approved'")
  const afterRemoval = await funnelReport(db, G, { now: NOW, env: { DAZL_ENV: 'production' } })
  assert.deepEqual(afterRemoval.totals.first_draft_decision, report.totals.first_draft_decision)
  assert.equal(report.totals.activated.count, 0)
  const staging = await funnelReport(db, G, { now: NOW, env: { DAZL_ENV: 'staging' } })
  assert.deepEqual(staging.totals.first_draft_decision, { eligible: 0, count: 0, rate: null })
})

async function user(db: Db, id: string, email: string, at: number) {
  await db.run('INSERT INTO users (id, email, password_hash, salt, created_at) VALUES (?, ?, ?, ?, ?)', [id, email, 'h', 's', at])
}
async function member(db: Db, tenant: string, id: string, role: string) {
  await db.run('INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES (?, ?, ?, ?)', [tenant, id, role, T0])
}
let seq = 0
// one play: status, source-checked count, and how many of its leads pass the usable-lead checks
async function play(db: Db, tenant: string, at: number, o: { status?: string; verified?: number; usable?: number; held?: number; test?: boolean; csv?: boolean } = {}) {
  const id = `job${++seq}`
  const marker = o.test ? 'test only' : 'software'
  await db.run(`INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location, query, csv_domain, created_at, finished_at, verified)
    VALUES (?, ?, 'running', 'Biz', ?, ?, 'saas founders hiring', ?, ?, ?, ?)`,
  [id, tenant, marker, o.test ? 'test only' : 'Toronto', o.csv ? 'csv.example.test' : null, at, o.status === 'failed' ? null : at + 600, o.verified ?? 0])
  for (let i = 0; i < (o.usable ?? 0); i++) await db.run("INSERT INTO leads (id, scan_job_id, company, signal, source_url, date_status, event_date, event_date_proof) VALUES (?, ?, 'Synthetic Co', 'raised a seed round', 'https://news.example.test/a', 'unverified', '2026-05-20', 'page_bound')", [`${id}-u${i}`, id])
  // held leads: in review, or with no verified date, never make a run usable
  for (let i = 0; i < (o.held ?? 0); i++) await db.run("INSERT INTO leads (id, scan_job_id, company, signal, source_url, date_status, review_reason) VALUES (?, ?, 'Synthetic Co', 'maybe hiring', 'https://news.example.test/b', 'unverified', 'identity')", [`${id}-h${i}`, id])
  // leads are only ever added to a running job (a store trigger); the run then ends as recorded
  await db.run('UPDATE scan_jobs SET status = ? WHERE id = ?', [o.status ?? 'done', id])
  return id
}
async function plan(db: Db, tenant: string, at: number, action: 'billing.plan_changed' | 'billing.payment_failed' | 'billing.refunded', summary: Record<string, unknown>) {
  await record(db, { tenantId: tenant, actorId: 'stripe', actorKind: 'service', action, resourceType: 'plan', summary }, at)
}
async function send(db: Db, to: string, at: number, o: { test?: boolean; signal?: string; source?: string } = {}) {
  const id = `msg${++seq}`
  await db.run("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, sent_at, test) VALUES (?, ?, ?, ?, 'Quick idea', 'A short synthetic first touch body.', 'sent', ?, ?)",
    [id, G, `lead-${id}`, to, at, o.test ? 1 : 0])
  if (o.signal) await db.run('INSERT INTO outreach_signal_context (message_id, tenant_id, lead_id, scan_job_id, signal_kind, source_kind, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [id, G, `lead-${id}`, 'gjob', o.signal, o.source ?? null, at])
  return id
}

// The synthetic population. Each account exercises one rule; the expected numbers below are counted by hand from it.
async function seed(db: Db) {
  await user(db, G, 'founder@growth.dazl-fixture.co', T0 - 100 * DAY)
  await member(db, G, G, 'owner')
  await user(db, 'S', 'staff@growth.dazl-fixture.co', T0 + 1 * DAY) // dazl staff: internal
  await member(db, G, 'S', 'admin')

  // A: contacted three times from two plays (one address, case and spaces vary), positive reply; signs up, activates,
  // repeats, pays, stays
  const a1 = await send(db, 'ana@quillfeather.co', T0, { signal: 'funding_round', source: 'news' })
  await send(db, ' Ana@Quillfeather.co ', T0 + 1 * DAY, { signal: 'hiring_surge', source: 'jobs' })
  await send(db, 'ANA@quillfeather.co', T0 + 2 * DAY)
  await db.run("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, from_email, excerpt, classification, received_at, outreach_message_id) VALUES ('g1', ?, 't1', 'ana@quillfeather.co', 'sounds good', 'positive', ?, ?)", [G, T0 + 3 * DAY, a1])
  await user(db, 'A', 'ana@quillfeather.co', T0 + 5 * DAY)
  await play(db, 'A', T0 + 6 * DAY, { verified: 2, usable: 2 })
  await play(db, 'A', T0 + 10 * DAY, { verified: 1, usable: 1 })
  await plan(db, 'A', T0 + 12 * DAY, 'billing.plan_changed', { plan: 'pro', previous: 'free', ends: false })

  // B: claimed a preview the growth workspace sent; plays finish with nothing usable
  await user(db, 'B', 'ben@harrowgate.io', T0 + 3 * DAY)
  await db.run("INSERT INTO preview_claims (id, run_id, seller_tenant_id, recipient_email, business, snapshot, created_at, expires_at, claimed_by_tenant, claimed_at) VALUES ('pc1', 'r1', ?, 'ben@harrowgate.io', 'Harrowgate', '{}', ?, ?, 'B', ?)", [G, T0, T0 + 30 * DAY, T0 + 3 * DAY])
  await play(db, 'B', T0 + 4 * DAY, { verified: 0, held: 3 })
  await play(db, 'B', T0 + 5 * DAY, { verified: 2, held: 2 }) // source-checked but every lead held: still not usable
  // B's invited teammate: a seat, not an acquisition
  await user(db, 'J', 'jo@harrowgate.io', T0 + 6 * DAY)
  await db.run("INSERT INTO invitations (id, tenant_id, email, role, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_by) VALUES ('inv1', 'B', 'jo@harrowgate.io', 'operator', 'th1', 'B', ?, ?, ?, 'J')", [T0, T0 + 9 * DAY, T0 + 6 * DAY])

  // C: unrelated signup; a colleague at the same company was contacted and booked, and a TEST message to C itself
  // was sent before signup. C only ever ran a test fixture: abandoned setup, unattributed
  await send(db, 'dan@lumenfold.com', T0)
  await db.run("INSERT INTO calcom_bookings (tenant_id, booking_uid, attendee_email, created_at) VALUES (?, 'bk1', 'Dan@Lumenfold.com', ?)", [G, T0 + 2 * DAY])
  await send(db, 'cara@lumenfold.com', T0, { test: true })
  await user(db, 'C', 'cara@lumenfold.com', T0 + 4 * DAY)
  await play(db, 'C', T0 + 5 * DAY, { verified: 3, usable: 3, test: true })
  await play(db, 'C', T0 + 5 * DAY, { verified: 3, usable: 3, csv: true }) // an import is not the account's own play

  // D: started a play that failed
  await user(db, 'D', 'dev@brightmoor.net', T0 + 2 * DAY)
  await play(db, 'D', T0 + 3 * DAY, { status: 'failed' })

  // E: contacted, signs up, activates (a same-day second run is not repeat use), pays, a payment fails, churns at day 60
  await send(db, 'eve@saltmarsh.co', T0 + 1 * DAY, { signal: 'hiring_surge', source: 'jobs' })
  await user(db, 'E', 'eve@saltmarsh.co', T0 + 7 * DAY)
  await play(db, 'E', T0 + 9 * DAY, { verified: 1, usable: 1 })
  await play(db, 'E', T0 + 9 * DAY + 3600, { verified: 1, usable: 1 })
  await plan(db, 'E', T0 + 20 * DAY, 'billing.plan_changed', { plan: 'pro', previous: 'free', ends: false })
  await plan(db, 'E', T0 + 30 * DAY, 'billing.payment_failed', { status: 'past_due' })
  await plan(db, 'E', T0 + 60 * DAY, 'billing.plan_changed', { plan: 'free', previous: 'pro', ends: true })

  // F: unattributed, activates, pays, is refunded in full (plan untouched): not retained
  await user(db, 'F', 'fay@copperline.org', T0 + 8 * DAY)
  await play(db, 'F', T0 + 11 * DAY, { verified: 4, usable: 1, held: 3 })
  await plan(db, 'F', T0 + 15 * DAY, 'billing.plan_changed', { plan: 'pro', previous: 'free', ends: false })
  await plan(db, 'F', T0 + 18 * DAY, 'billing.refunded', { full: true })

  // H: contacted only AFTER signing up: unattributed
  await user(db, 'H', 'hal@tidewell.io', T0 + 2 * DAY)
  await send(db, 'hal@tidewell.io', T0 + 9 * DAY)

  // I: contacted, then unsubscribed from the growth workspace: attribution unknown (consent withdrawn)
  await send(db, 'ivy@ferncastle.co', T0)
  await db.run("INSERT INTO suppressions (tenant_id, email, reason) VALUES (?, 'ivy@ferncastle.co', 'unsubscribe')", [G])
  await user(db, 'I', 'ivy@ferncastle.co', T0 + 3 * DAY)

  // M: paid before the audit trail existed: the verified checkout conversion stands in; still Pro
  await user(db, 'M', 'max@orchardpeak.co', T0 + 2 * DAY)
  await db.run("INSERT INTO lifecycle_events (event_key, kind, email, account_tenant, created_at, activated_at) VALUES ('payment|max@orchardpeak.co', 'payment', 'max@orchardpeak.co', 'M', ?, ?)", [T0 + 8 * DAY, T0 + 8 * DAY])
  await db.run("INSERT INTO tenant_plans (tenant_id, plan) VALUES ('M', 'pro')")

  // L: signed up five days ago: immature for every window
  await user(db, 'L', 'lee@ashgrove.co', NOW - 5 * DAY)

  // synthetic accounts and a synthetic prospect: excluded
  await user(db, 'K1', 'k@example.com', T0 + 2 * DAY)
  await user(db, 'K2', 'qa@foo.test', T0 + 2 * DAY)
  await send(db, 'buyer@example.org', T0)

  // a team workspace with two owners pays: which account it belongs to is ambiguous, so it stays unmatched
  await member(db, 'TW', 'A', 'owner'); await member(db, 'TW', 'E', 'owner')
  await plan(db, 'TW', T0 + 30 * DAY, 'billing.plan_changed', { plan: 'pro', previous: 'free', ends: false })

  // the growth workspace's own Pro plan and its own plays are dazl's, never a customer's
  await plan(db, G, T0, 'billing.plan_changed', { plan: 'pro', previous: 'free', ends: false })
  await play(db, G, T0, { verified: 5, usable: 5 })

  // reply reading on for the growth workspace; no Cal.com hook
  await db.run("INSERT INTO mail_read_consent (tenant_id, version) VALUES (?, 'v1')", [G])
  // cost: the growth workspace's monthly model spend (daily rows are the same money again), and dazl-funded trial runs
  for (const [p, usd] of [['m:2026-06', 12.5], ['m:2026-07', 7.5], ['d:2026-06-02', 99]] as const)
    await db.run('INSERT INTO tenant_spend_pools (tenant_id, period, reserved_usd, reported_usd, calls, updated_at) VALUES (?, ?, ?, ?, 1, ?)', [G, p, usd, usd, T0])
  await db.run("INSERT INTO trial_reservations (id, tenant_id, reserve_usd, day, created_at, settled_at, spent_usd) VALUES ('tr1', 'A', 0.5, 1, ?, ?, 0.4)", [T0, T0 + 6 * DAY])
  await db.run("INSERT INTO trial_reservations (id, tenant_id, reserve_usd, day, created_at) VALUES ('tr2', 'B', 0.5, 1, ?)", [T0])
}

const ENV = { DAZL_ENV: 'production' }

bothEngines('funnel: one count per customer, distinct setup/payment states, first-party attribution, matured windows, cost', async ({ db }) => {
  await seed(db)
  const r = await funnelReport(db, G, { now: NOW, env: ENV })
  const t = r.totals
  assert.equal(t.signups, 10) // A B C D E F H I L M
  assert.deepEqual(r.excluded, { staging_environment: false, synthetic_accounts: 2, internal_accounts: 2, invited_members: 1, test_runs: 1, test_messages: 1 })
  assert.deepEqual(t.attribution, { direct: 1, assisted: 2, unattributed: 6, unknown_opted_out: 1 })
  assert.equal(r.attribution.causal, 'not_established')
  assert.deepEqual(t.setup, { abandoned_setup: 5, search_in_progress: 0, runs_failed: 1, zero_result: 1, activated: 3 })
  assert.deepEqual(t.activated, { eligible: 9, count: 3, rate: 3 / 9 })
  assert.deepEqual(t.repeat_use, { eligible: 3, count: 1, rate: 1 / 3 })
  assert.equal(t.paid, 4)
  assert.equal(t.activated_paying, 3)
  assert.deepEqual([t.payment_failed, t.refunded, t.churned, t.lapsed], [1, 1, 1, 0])
  assert.deepEqual(t.retained, { d30: { eligible: 4, count: 3, rate: 0.75 }, d90: { eligible: 4, count: 2, rate: 0.5 } })

  assert.deepEqual(r.prospects, { contacted: 5, qualified_conversations: 2, signed_up: 2, activated: 2, paid: 2, reply_reading: true, bookings_hook: false })
  const src = Object.fromEntries(r.attribution.by_source.map(s => [`${s.signal_kind}/${s.source_kind}`, s]))
  assert.deepEqual({ ...src['funding_round/news'] }, { signal_kind: 'funding_round', source_kind: 'news', contacted: 1, qualified: 1, signed_up: 1, activated: 1, paid: 1 })
  assert.equal(src['hiring_surge/jobs'].signed_up, 1)
  assert.equal(src['null/null'].contacted, 3) // dan, hal, ivy: no snapshot is an explicit unknown bucket

  assert.deepEqual(r.cohorts.map(c => [c.cohort, c.signups, c.mature]), [['2026-06', 9, true], ['2026-12', 1, false]])
  assert.deepEqual(r.cohorts[1].activated, { eligible: 0, count: 0, rate: null })

  assert.equal(r.cost.recorded_usd, 20.4)
  assert.equal(r.cost.complete, false)
  assert.deepEqual(r.cost.components.filter(c => c.status === 'not_recorded').map(c => c.name), ['enrichment'])
  // no model call rows: the pool's vendor-settled total is the model spend (the larger of the two, never added)
  assert.deepEqual(r.cost.model_spend, { token_priced_usd: 0, pool_reported_usd: 20, counted_usd: 20, rule: r.cost.model_spend.rule })
  assert.deepEqual(r.cost.components.filter(c => ['scans', 'outreach_drafting', 'evaluation'].includes(c.name)).map(c => [c.name, c.usd, c.status, c.priced_calls, c.unpriced_calls]),
    [['scans', 0, 'recorded', 0, 0], ['outreach_drafting', 0, 'recorded', 0, 0], ['evaluation', 0, 'recorded', 0, 0]])
  assert.deepEqual(r.cost.per_activated_paying, { customers: 3, usd_lower_bound: 6.8 })
  assert.deepEqual(r.cost.per_retained_paying, { window_days: 30, customers: 3, usd_lower_bound: 6.8 })
  assert.deepEqual(r.coverage.payment_timeline, { audit: 3, lifecycle_fallback: 1 })
  assert.equal(r.coverage.refund_events, 1)
  assert.equal(r.coverage.unmatched_paid_workspaces, 1)
  assert.equal(r.coverage.unsettled_trial_reservations, 1)
  assert.equal(r.coverage.attribution_known, 0.9)
  assert.ok(r.coverage.notes.some(n => /Cal\.com/.test(n)))

  // aggregate only: no address, account or workspace id leaves the report
  const body = JSON.stringify(r)
  for (const s of ['quillfeather', 'harrowgate', 'lumenfold', 'saltmarsh', 'orchardpeak', 'dazl-fixture', G, '"TW"']) assert.ok(!body.includes(s), s)
})

bothEngines('funnel: recomputing is stable, and more messages or visits never add a customer', async ({ db }) => {
  await seed(db)
  const before = await funnelReport(db, G, { now: NOW, env: ENV })
  await send(db, 'ana@quillfeather.co', T0 + 3 * DAY) // a fourth touch to A
  await play(db, 'A', T0 + 40 * DAY, { verified: 1, usable: 1 }) // another visit and play
  const after = await funnelReport(db, G, { now: NOW, env: ENV })
  assert.equal(after.totals.signups, before.totals.signups)
  assert.equal(after.prospects.contacted, before.prospects.contacted)
  assert.deepEqual(after.totals.setup, before.totals.setup)
  assert.equal(after.totals.paid, before.totals.paid)
})

bothEngines('funnel: on a staging server every row is test data and nothing is counted', async ({ db }) => {
  await seed(db)
  const r = await funnelReport(db, G, { now: NOW, env: { DAZL_ENV: 'staging' } })
  assert.equal(r.environment, 'staging')
  assert.equal(r.excluded.staging_environment, true)
  assert.equal(r.totals.signups, 0)
  assert.equal(r.totals.paid, 0)
  assert.equal(r.excluded.synthetic_accounts, 13)
})

bothEngines('funnel: a lapse to Free without an end, and a fallback payment with no known end, are not guessed', async ({ db }) => {
  await user(db, G, 'founder@growth.dazl-fixture.co', T0 - DAY)
  await user(db, 'P', 'pat@marblecove.co', T0)
  await plan(db, 'P', T0 + DAY, 'billing.plan_changed', { plan: 'pro', previous: 'free', ends: false })
  await plan(db, 'P', T0 + 10 * DAY, 'billing.plan_changed', { plan: 'free', previous: 'pro', ends: false, status: 'unpaid' })
  await user(db, 'Q', 'quin@marblecove.co', T0)
  await db.run("INSERT INTO lifecycle_events (event_key, kind, email, account_tenant, created_at, activated_at) VALUES ('payment|quin@marblecove.co', 'payment', 'quin@marblecove.co', 'Q', ?, ?)", [T0 + DAY, T0 + DAY])
  const r = await funnelReport(db, G, { now: NOW, env: ENV })
  assert.equal(r.totals.lapsed, 1)
  assert.equal(r.totals.churned, 0)
  assert.deepEqual(r.totals.retained.d30, { eligible: 1, count: 0, rate: 0 }) // Q's retention is unknown, not lost
  assert.equal(r.coverage.retention_unknown, 1)
})

bothEngines('funnel: a partial refund stays retained and is reported as partial; a full refund (or a refund after the window) is the only one that costs retention', async ({ db }) => {
  await user(db, G, 'founder@growth.dazl-fixture.co', T0 - DAY)
  const pay = async (id: string, email: string) => {
    await user(db, id, email, T0)
    await plan(db, id, T0 + DAY, 'billing.plan_changed', { plan: 'pro', previous: 'free', ends: false })
  }
  await pay('RP', 'rp@marblecove.co'); await plan(db, 'RP', T0 + 5 * DAY, 'billing.refunded', { full: false }) // goodwill credit: kept
  await pay('RF', 'rf@marblecove.co'); await plan(db, 'RF', T0 + 5 * DAY, 'billing.refunded', { full: true }) // whole charge back: lost
  await pay('RM', 'rm@marblecove.co'); await plan(db, 'RM', T0 + 5 * DAY, 'billing.refunded', {}) // doubtful row (no flag): never counted as a full refund
  await pay('RS', 'rs@marblecove.co'); await plan(db, 'RS', T0 + 5 * DAY, 'billing.refunded', { full: 'true' }) // wrong type: not a full refund either
  const r = await funnelReport(db, G, { now: NOW, env: ENV })
  assert.deepEqual(r.totals.retained.d30, { eligible: 4, count: 3, rate: 0.75 }) // only RF drops out
  assert.equal(r.totals.refunded, 1)
  assert.equal(r.totals.partial_refunds, 3)
  assert.equal(r.coverage.refund_events, 4)
  assert.equal(r.coverage.partial_refund_events, 3)
  assert.match(r.definitions.retained, /without a full refund/)
  assert.equal(r.cost.per_retained_paying.customers, 3)
})

bothEngines('charge.refunded is recorded for the report and changes no plan; a replay records nothing twice', async ({ db }) => {
  const checkout = { id: 'evt_c1', type: 'checkout.session.completed', created: T0, data: { object: { mode: 'subscription', client_reference_id: 'R', customer: 'cus_r', subscription: 'sub_r' } } }
  assert.equal(await applyStripeEvent(db, checkout), 'applied')
  const refund = { id: 'evt_r1', type: 'charge.refunded', created: T0 + DAY, data: { object: { customer: 'cus_r', refunded: true } } }
  assert.equal(await applyStripeEvent(db, refund), 'applied')
  assert.equal(await applyStripeEvent(db, refund), 'duplicate')
  const rows = await db.all<{ summary: string }>("SELECT summary FROM audit_events WHERE tenant_id = 'R' AND action = 'billing.refunded'")
  assert.equal(rows.length, 1)
  assert.equal(JSON.parse(rows[0].summary).full, true)
  assert.equal((await db.get<{ plan: string }>("SELECT plan FROM tenant_plans WHERE tenant_id = 'R'"))!.plan, 'pro')
  // a refund for a customer no tenant has changes nothing
  assert.equal(await applyStripeEvent(db, { id: 'evt_r2', type: 'charge.refunded', data: { object: { customer: 'cus_unknown', refunded: true } } }, { log: () => {} }), 'ignored')
})

// #404 cost: model calls priced from recorded tokens at the served model's listed price (claude-sonnet-4-5: $3 in, $15 out per
// million; cache reads 0.1x and writes 2x the input price). Every malformed or unpriced row is an unpriced call, never $0.
async function scanCall(db: Db, tenant: string, model: string | null, input: number | null, output: number | null) {
  await db.run("INSERT INTO scan_model_calls (tenant_id, job_id, attempt, seq, stage, method, model_served, input_tokens, output_tokens, outcome, prompt_chars) VALUES (?, NULL, 0, ?, 'extraction', 'completeDetailed', ?, ?, ?, 'ok', 100)",
    [tenant, ++seq, model, input, output])
}
async function draftCall(db: Db, tenant: string, outcome: string, model: string | null, t: (number | null)[] = [null, null, null, null]) {
  await db.run("INSERT INTO outreach_llm_usage (tenant_id, message_id, purpose, vendor, outcome, model, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens) VALUES (?, ?, 'polish', 'anthropic', ?, ?, ?, ?, ?, ?)",
    [tenant, `m${++seq}`, outcome, model, ...t])
}
async function qualCall(db: Db, tenant: string, status: string, model: string | null, usage: string | null) {
  await db.run('INSERT INTO lead_qualifications (tenant_id, lead_id, prompt_sha256, status, vendor, model, served_model, usage) VALUES (?, ?, ?, ?, \'anthropic\', \'claude-sonnet-4-5\', ?, ?)',
    [tenant, `lead${++seq}`, 'sha', status, model, usage])
}
async function seedCalls(db: Db) {
  await user(db, G, 'founder@growth.dazl-fixture.co', T0 - DAY)
  // scans: one priced ($3 + $1.50), a research call with no tokens, an unlisted model, a corrupt huge count; another workspace's call
  await scanCall(db, G, 'claude-sonnet-4-5-20250929', 1_000_000, 100_000)
  await scanCall(db, G, null, null, null)
  await scanCall(db, G, 'gpt-unlisted', 10, 10)
  await scanCall(db, G, 'claude-sonnet-4-5', MAX_CALL_TOKENS + 1, 10)
  await scanCall(db, 'A', 'claude-sonnet-4-5', 1_000_000, 0)
  // drafting: one priced with cache ($0.30 + $0.15 + $0.30 + $0.60); a refusal before any call; a pending (crashed) call; a negative count
  await draftCall(db, G, 'rewritten', 'claude-sonnet-4-5', [100_000, 10_000, 1_000_000, 100_000])
  await draftCall(db, G, 'no_key', null)
  await draftCall(db, G, 'spend_limit', null)
  await draftCall(db, G, 'pending', null)
  await draftCall(db, G, 'error', 'claude-sonnet-4-5', [-5, 10, null, null])
  await draftCall(db, 'B', 'rewritten', 'claude-sonnet-4-5', [1_000_000, 0, null, null])
  // evaluation: one priced ($0.60 + $0.30); not JSON, an array, a string count, a failed and a running claim; another workspace's
  await qualCall(db, G, 'done', 'claude-sonnet-4-5', '{"input_tokens":200000,"output_tokens":20000}')
  await qualCall(db, G, 'done', 'claude-sonnet-4-5', 'not json')
  await qualCall(db, G, 'done', 'claude-sonnet-4-5', '[1,2]')
  await qualCall(db, G, 'done', 'claude-sonnet-4-5', '{"input_tokens":"5","output_tokens":1}')
  await qualCall(db, G, 'failed', null, null)
  await qualCall(db, G, 'running', null, null)
  await qualCall(db, 'B', 'done', 'claude-sonnet-4-5', '{"input_tokens":1000000,"output_tokens":0}')
}

bothEngines('cost: model tokens of the growth workspace are priced per call; malformed rows are unpriced, other workspaces never count', async ({ db }) => {
  await seedCalls(db)
  await db.run('INSERT INTO tenant_spend_pools (tenant_id, period, reserved_usd, reported_usd, calls, updated_at) VALUES (?, ?, 5, 5, 1, ?)', [G, 'm:2026-06', T0])
  const r = await funnelReport(db, G, { now: NOW, env: ENV })
  const by = Object.fromEntries(r.cost.components.map(c => [c.name, [c.usd, c.status, c.priced_calls, c.unpriced_calls]]))
  assert.deepEqual(by.scans, [4.5, 'partial', 1, 3])
  assert.deepEqual(by.outreach_drafting, [1.35, 'partial', 1, 2])
  assert.deepEqual(by.evaluation, [0.9, 'partial', 1, 5])
  assert.deepEqual(by.enrichment, [null, 'not_recorded', undefined, undefined])
  assert.deepEqual({ ...r.cost.model_spend, rule: '' }, { token_priced_usd: 6.75, pool_reported_usd: 5, counted_usd: 6.75, rule: '' })
  assert.equal(r.cost.recorded_usd, 6.75)
  assert.equal(r.cost.complete, false)
  // a larger pool total (calls with no token row) is counted instead; the two are never added
  await db.run('INSERT INTO tenant_spend_pools (tenant_id, period, reserved_usd, reported_usd, calls, updated_at) VALUES (?, ?, 5, 5, 1, ?)', [G, 'm:2026-07', T0])
  const r2 = await funnelReport(db, G, { now: NOW, env: ENV })
  assert.deepEqual([r2.cost.model_spend.counted_usd, r2.cost.recorded_usd], [10, 10])
  // with scan usage recording off the scan line is a lower bound even when every stored call is priced
  const r3 = await funnelReport(db, G, { now: NOW, env: { ...ENV, DAZL_MODEL_USAGE: '0' } })
  assert.match(r3.cost.components.find(c => c.name === 'scans')!.note, /DAZL_MODEL_USAGE=0/)
  // fails without the fix: before #404 pricing, drafting and evaluation were not_recorded and recorded_usd was the pool alone
  assert.notEqual(r.cost.recorded_usd, 5)
})

test('usage parsing: wrong types, negatives, fractions, huge, non-JSON and nested values are no price (fail closed)', () => {
  assert.equal(usageOf(null, null), undefined)
  assert.deepEqual(usageOf('12', '3'), { input_tokens: 12, output_tokens: 3 }) // Postgres BIGINT text
  for (const [i, o] of [[1.5, 2], [true, 1], [-1, 1], ['1e3', 1], [MAX_CALL_TOKENS + 1, 1], [{}, 1], [[1], 1], [5, null], [NaN, 1], [Infinity, 1]] as unknown[][]) {
    const priced = priceModelRows([{ purpose: 'scans', model: 'claude-sonnet-4-5', usage: usageOf(i, o), call: true }])
    assert.deepEqual([priced.scans.priced_calls, priced.scans.unpriced_calls], [0, 1], JSON.stringify([i, o]))
  }
  for (const t of [undefined, null, 123, '', 'x'.repeat(3000), 'null', '[]', '"s"', '{"input_tokens":{"a":1},"output_tokens":1}', '{"input_tokens":1}', '{\uD800}'] as unknown[])
    assert.equal(priceModelRows([{ purpose: 'evaluation', model: 'claude-sonnet-4-5', usage: jsonUsage(t), call: true }]).evaluation.unpriced_calls, 1, String(t).slice(0, 40))
  // extra keys are ignored; an unlisted or missing model is unpriced; a refusal row is not a call
  const ok = priceModelRows([
    { purpose: 'evaluation', model: 'claude-sonnet-4-5', usage: jsonUsage('{"input_tokens":1000000,"output_tokens":0,"server_tool_use":{"web_search_requests":2}}'), call: true },
    { purpose: 'evaluation', model: 'other-model', usage: usageOf(1, 1), call: true },
    { purpose: 'evaluation', model: null, usage: usageOf(1, 1), call: true },
    { purpose: 'evaluation', model: 'claude-sonnet-4-5', usage: undefined, call: false },
  ]).evaluation
  assert.deepEqual(ok, { usd: 3, priced_calls: 1, unpriced_calls: 2 })
})

// #404 owner decision (2026-11-03 night): 14-day activation, 30- and 90-day retention. Boundaries are inclusive and a
// window counts only once it has fully elapsed.
bothEngines('windows: activation within exactly 14 days, repeat within 30, retention at 30 and 90 days; immature windows are not counted', async ({ db }) => {
  assert.equal(ACTIVATION_DAYS, 14); assert.equal(REPEAT_DAYS, 30); assert.deepEqual([...RETENTION_DAYS], [30, 90])
  await user(db, G, 'founder@growth.dazl-fixture.co', T0 - DAY)
  // W1: first usable play finishes exactly 14 days after signup (activated), and its repeat exactly 30 days later (counts)
  await user(db, 'W1', 'wa@northfield.co', T0)
  await play(db, 'W1', T0 + 14 * DAY - 600, { verified: 1, usable: 1 })
  await play(db, 'W1', T0 + 44 * DAY - 600, { verified: 1, usable: 1 })
  // W2: one second too late for activation
  await user(db, 'W2', 'wb@northfield.co', T0)
  await play(db, 'W2', T0 + 14 * DAY - 599, { verified: 1, usable: 1 })
  // W5: activated on day 1; its second play is one second past the 30-day repeat window
  await user(db, 'W5', 'we@northfield.co', T0)
  await play(db, 'W5', T0 + DAY - 600, { verified: 1, usable: 1 })
  await play(db, 'W5', T0 + 31 * DAY - 599, { verified: 1, usable: 1 })
  // W3 signed up exactly 14 days before the report (eligible); W4 one second later (not yet eligible)
  await user(db, 'W3', 'wc@northfield.co', NOW - 14 * DAY)
  await user(db, 'W4', 'wd@northfield.co', NOW - 14 * DAY + 1)
  const r = await funnelReport(db, G, { now: NOW, env: ENV })
  assert.deepEqual(r.totals.activated, { eligible: 4, count: 2, rate: 0.5 })
  // W2's late first result is its setup state, not an activation: it never enters repeat use (fails without activatedInWindow: eligible 3)
  assert.deepEqual(r.totals.repeat_use, { eligible: 2, count: 1, rate: 0.5 })
  assert.equal(r.totals.setup.activated, 3)
  assert.match(r.definitions.activation, /within 14 days/)
  assert.match(r.definitions.retained, /30, 90/)

  // retention: P pays on day 1 and stays on Pro
  await user(db, 'P', 'pat@northfield.co', T0)
  const paid = T0 + DAY
  await plan(db, 'P', paid, 'billing.plan_changed', { plan: 'pro', previous: 'free', ends: false })
  const at = async (now: number) => (await funnelReport(db, G, { now, env: ENV })).totals.retained
  assert.deepEqual(await at(paid + 30 * DAY - 1), { d30: { eligible: 0, count: 0, rate: null }, d90: { eligible: 0, count: 0, rate: null } })
  assert.deepEqual(await at(paid + 30 * DAY), { d30: { eligible: 1, count: 1, rate: 1 }, d90: { eligible: 0, count: 0, rate: null } })
  assert.deepEqual(await at(paid + 90 * DAY - 1), { d30: { eligible: 1, count: 1, rate: 1 }, d90: { eligible: 0, count: 0, rate: null } })
  assert.deepEqual(await at(paid + 90 * DAY), { d30: { eligible: 1, count: 1, rate: 1 }, d90: { eligible: 1, count: 1, rate: 1 } })
})

bothEngines('first completed search has its own denominator and requires a recorded completion after signup', async ({ db }) => {
  for (const id of ['empty', 'ready', 'no-time', 'before', 'late', 'recent-ready', 'recent-empty']) {
    await user(db, id, `${id}@fixture-company.co`, id.startsWith('recent-') ? NOW - DAY : T0)
  }
  await play(db, 'empty', T0 + 1)
  await play(db, 'ready', T0 + 1, { verified: 1, usable: 1 })
  const unrecorded = await play(db, 'no-time', T0 + 1, { verified: 1, usable: 1 })
  await db.run('UPDATE scan_jobs SET finished_at = NULL WHERE id = ?', [unrecorded])
  await play(db, 'before', T0 - DAY, { verified: 1, usable: 1 })
  await play(db, 'late', T0 + (ACTIVATION_DAYS + 1) * DAY, { verified: 1, usable: 1 })
  await play(db, 'recent-ready', NOW - DAY + 1, { verified: 1, usable: 1 })
  await play(db, 'recent-empty', NOW - DAY + 1)

  const r = await funnelReport(db, G, { now: NOW, env: ENV })
  assert.deepEqual(r.totals.first_completed_search, { eligible: 5, count: 2, rate: 0.4 })
  assert.equal(r.totals.observed_first_completions, 4)
  assert.equal(r.cohorts[0].observed_first_completions, 2)
  assert.equal(r.cohorts.at(-1)?.observed_first_completions, 2)
  assert.deepEqual(r.totals.activated, { eligible: 5, count: 1, rate: 0.2 })
  assert.equal(r.totals.observed_activations, 2)
  assert.equal(r.cohorts[0].observed_activations, 1)
  assert.equal(r.cohorts.at(-1)?.observed_activations, 1)
  assert.deepEqual(r.cohorts.at(-1)?.activated, { eligible: 0, count: 0, rate: null })
  assert.deepEqual(r.cohorts.at(-1)?.first_completed_search, { eligible: 0, count: 0, rate: null })
})

bothEngines('#2254 production replay counts the first completion only after the recorded finish', async ({ db }) => {
  // #1157 comment 6885847972: the production scan was running with zero leads at +23 s
  // and its stored finish was +83 s. Replay that poll with a synthetic account and shifted clock.
  const createdAt = T0 + 1
  await user(db, 'sample', 'sample@fixture-company.co', T0)
  const job = await play(db, 'sample', createdAt, { status: 'running' })
  await db.run('UPDATE scan_jobs SET finished_at = NULL WHERE id = ?', [job])

  const { totals } = await funnelReport(db, G, { now: createdAt + 23, env: ENV })
  assert.equal(totals.setup.search_in_progress, 1)
  assert.equal(totals.setup.runs_failed, 0)
  assert.equal(totals.observed_activations, 0)

  // The search can finish after the report takes its timestamp but before the query reads the row.
  const finishedAt = createdAt + 83
  await db.run("UPDATE scan_jobs SET status = 'done', finished_at = ? WHERE id = ?", [finishedAt, job])
  const beforeFinish = (await funnelReport(db, G, { now: createdAt + 23, env: ENV })).totals
  assert.equal(beforeFinish.setup.search_in_progress, 1)
  assert.equal(beforeFinish.setup.runs_failed, 0)
  assert.equal(beforeFinish.setup.zero_result, 0)
  assert.equal(beforeFinish.observed_first_completions, 0)

  const atFinish = (await funnelReport(db, G, { now: finishedAt, env: ENV })).totals
  assert.equal(atFinish.setup.search_in_progress, 0)
  assert.equal(atFinish.setup.zero_result, 1)
  assert.equal(atFinish.observed_first_completions, 1)
  assert.deepEqual(atFinish.first_completed_search, { eligible: 0, count: 0, rate: null })
})

bothEngines('setup separates active searches from failed searches without changing completion or activation', async ({ db }) => {
  for (const id of ['queued', 'running', 'retry', 'failed-only', 'empty-then-retry', 'activated-then-retry']) {
    await user(db, id, `${id}@fixture-company.co`, T0)
  }
  await play(db, 'queued', T0 + 1, { status: 'pending' })
  await play(db, 'running', T0 + 1, { status: 'running' })
  await play(db, 'retry', T0 + 1, { status: 'failed' })
  await play(db, 'retry', T0 + DAY, { status: 'pending' })
  await play(db, 'failed-only', T0 + 1, { status: 'failed' })
  await play(db, 'empty-then-retry', T0 + 1)
  await play(db, 'empty-then-retry', T0 + DAY, { status: 'pending' })
  await play(db, 'activated-then-retry', T0 + 1, { verified: 1, usable: 1 })
  await play(db, 'activated-then-retry', T0 + DAY, { status: 'pending' })
  await db.run("UPDATE scan_jobs SET finished_at = NULL WHERE status IN ('pending', 'running')")

  const { totals } = await funnelReport(db, G, { now: NOW, env: ENV })
  assert.deepEqual(totals.setup, { abandoned_setup: 0, search_in_progress: 3, runs_failed: 1, zero_result: 1, activated: 1 })
  assert.deepEqual(totals.first_completed_search, { eligible: 6, count: 2, rate: 2 / 6 })
  assert.equal(totals.observed_activations, 1)
})

bothEngines('a search committed as the report reads jobs includes its usable leads', async ({ db }) => {
  // The same production timing receipt reports a successful finish at +83 seconds and one source-checked lead.
  await user(db, 'finishing', 'finishing@fixture-company.co', T0)
  const createdAt = T0 + 1
  const finishedAt = createdAt + 83
  let committed = false
  const duringCompletion: Db = {
    ...db,
    async all<T>(sql: string, params?: Param[]) {
      if (!committed && sql.includes('FROM scan_jobs j')) {
        const job = await play(db, 'finishing', createdAt, { verified: 1, usable: 1 })
        await db.run('UPDATE scan_jobs SET finished_at = ? WHERE id = ?', [finishedAt, job])
        committed = true
      }
      return db.all<T>(sql, params)
    },
  }
  const { totals } = await funnelReport(duringCompletion, G, { now: finishedAt, env: ENV })
  assert.equal(committed, true)
  assert.equal(totals.setup.zero_result, 0)
  assert.equal(totals.setup.activated, 1)
  assert.equal(totals.observed_activations, 1)
})

test('reserved test domains are synthetic; ordinary domains are not', () => {
  for (const e of ['a@example.com', 'a@sub.example.org', 'a@x.test', 'a@x.example', 'a@x.invalid', 'a@localhost.localhost', 'nobody']) assert.equal(syntheticEmail(e), true, e)
  for (const e of ['a@quillfeather.co', 'a@examples.com', 'a@testing.io']) assert.equal(syntheticEmail(e), false, e)
})

test('GET /api/growth/funnel: owners of the configured growth workspace only', () => {
  const web = fileURLToPath(new URL('..', import.meta.url))
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', '--test', './test/helpers/growth-funnel-route-runtime.mts'], { cwd: web, env, encoding: 'utf8', timeout: 120000 })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /GROWTH ROUTE ok/)
})

// #1176 (council review): what a run's `usable` count must NOT include, each on the rule the lead card uses (eventDayVerified) and the gate marker.
// One account whose only leads are all of those kinds stays "zero_result"; one account with a single proven, gate-clean, past-dated lead is "activated".
bothEngines('#1176 usable leads: a retired verified status without proof, a posting day on a non-hiring trigger, a future day and a failed required check do not activate an account', async ({ db }) => {
  await user(db, G, 'founder@growth.dazl-fixture.co', T0 - 100 * DAY)
  await member(db, G, G, 'owner')
  for (const [t, email] of [['NEG', 'neg@usable.dazl-fixture.co'], ['POS', 'pos@usable.dazl-fixture.co'], ['POS2', 'pos2@usable.dazl-fixture.co']]) { await user(db, t, email, T0); await member(db, t, t, 'owner') }
  const run = (tenant: string, at: number) => play(db, tenant, at, { status: 'running', verified: 1 })   // leads are added while it runs, then it finishes
  const add = (id: string, n: string, o: { status: string; proof: string | null; signal: string; date: string }) => db.run("INSERT INTO leads (id, scan_job_id, company, signal, source_url, date_status, event_date, event_date_proof) VALUES (?, ?, 'Synthetic Co', ?, 'https://news.example.test/' || ?, ?, ?, ?)", [`${id}-${n}`, id, o.signal, n, o.status, o.date, o.proof])
  const neg = await run('NEG', T0 + DAY)
  await add(neg, 'retired', { status: 'verified', proof: null, signal: 'opened a second office', date: '2026-05-20' })           // before 2026-10-23: no proof
  await add(neg, 'boardfunding', { status: 'unverified', proof: 'ats_structured', signal: 'raised a seed round', date: '2026-05-20' }) // a posting day does not date a funding round
  await add(neg, 'future', { status: 'unverified', proof: 'page_bound', signal: 'opened a second office', date: '2999-01-01' })
  await add(neg, 'gatefailed', { status: 'unverified', proof: 'page_bound', signal: 'opened a second office', date: '2026-05-20' })
  await db.run("INSERT INTO lead_enrichments (id, lead_id, tenant_id, connector, kind, value, source_url, source_date, retrieved_at) VALUES ('g1', ?, 'NEG', 'scan:gate', 'gate_failed', 'sales_hiring_check_failed', 'https://invalid.example/', '2026-11-13', 1)", [`${neg}-gatefailed`])
  await db.run("UPDATE scan_jobs SET status = 'done' WHERE id = ?", [neg])
  const pos = await run('POS', T0 + DAY)
  await add(pos, 'good', { status: 'unverified', proof: 'page_bound', signal: 'opened a second office', date: '2026-05-20' })
  await db.run("UPDATE scan_jobs SET status = 'done' WHERE id = ?", [pos])
  const pos2 = await run('POS2', T0 + DAY)
  await add(pos2, 'good2', { status: 'unverified', proof: 'ats_structured', signal: 'hiring a sales manager', date: '2026-05-20' })
  await db.run("UPDATE scan_jobs SET status = 'done' WHERE id = ?", [pos2])
  const t = (await funnelReport(db, G, { now: NOW, env: ENV })).cohorts[0]
  // Asymmetric on purpose: two proven accounts and one that is not. On main (reading the retired status) the roles swap, 1 activated and 2 zero_result,
  // so a totals check that passed with the roles swapped cannot pass there.
  assert.deepEqual(t.setup, { abandoned_setup: 0, search_in_progress: 0, runs_failed: 0, zero_result: 1, activated: 2 })
})

bothEngines('#2254 repeated useful clicks count once and undo removes the owner acceptance', async ({ db }) => {
  const owner = 'saved-owner'
  await user(db, owner, 'saved@dazl-fixture.co', T0)
  const job = await play(db, owner, T0, { verified: 1, usable: 1 })
  const lead = job + '-u0'
  const totals = async () => (await funnelReport(db, G, { now: NOW, env: { DAZL_ENV: 'production' } })).totals
  const mark = () => markUseful(db, owner, lead, owner, (T0 + 700) * 1000)
  const clicks = await Promise.all([mark(), mark()])
  assert.equal(clicks.filter(c => c.created).length, 1)
  assert.equal(clicks[0].row.id, clicks[1].row.id)
  assert.equal((await totals()).first_lead_accepted.count, 0, 'missing role evidence cannot confer owner credit')
  await record(db, {
    tenantId: owner, actorId: owner, action: 'pipeline.accepted', resourceType: 'lead', resourceId: lead,
    summary: { version: clicks[0].row.version, actor_role: 'owner' },
  }, T0 + 700)
  const saved = await totals()
  assert.equal(saved.first_lead_accepted.count, 1)
  assert.equal(saved.first_draft_decision.count, 0)
  assert.equal(await undoUseful(db, owner, lead, owner, clicks[0].row.id, (T0 + 800) * 1000), true)
  assert.equal((await totals()).first_lead_accepted.count, 0)
})

bothEngines('#2254 explicit owner acceptance is separate from a usable result or draft review', async ({ db }) => {
  const now = T0 + 30 * DAY
  for (const owner of ['yes', 'reset', 'other', 'test', 'later', 'young', 'rejected', 'promoted', 'noRole', 'wrongVersion', 'during']) {
    const start = owner === 'young' ? now - DAY : T0
    await user(db, owner, owner + '@dazl-fixture.co', start)
    const job = await play(db, owner, start, { verified: 2, usable: 2, test: owner === 'test' })
    for (let i = 0; i < 2; i++) {
      const at = owner === 'later' ? now + 1 : owner === 'during' ? start + 300 : start + 660
      const actor = owner === 'other' ? 'yes' : owner
      await record(db, {
        tenantId: owner, actorId: actor, action: 'pipeline.accepted', resourceType: 'lead', resourceId: job + '-u' + i,
        summary: { version: owner === 'wrongVersion' ? 42 : i + 1, actor_role: owner === 'promoted' ? 'operator' : owner === 'noRole' ? undefined : 'owner' },
      }, at)
      await db.run(`INSERT INTO lead_feedback
        (id, tenant_id, version, verdict, level, company_key, lead_id, job_id, actor_id, created_at, reset_at, note)
        VALUES (?, ?, ?, ?, 'account', 'fixture', ?, ?, ?, ?, ?, 'private feedback')`, [
        job + '-' + i, owner, i + 1, owner === 'rejected' ? 'reject' : 'accept', job + '-u' + i, job,
        actor, at, owner === 'reset' ? start + 900 : null,
      ])
    }
  }
  const report = await funnelReport(db, G, { now, env: { DAZL_ENV: 'production' } })
  assert.deepEqual(report.totals.first_lead_accepted, { eligible: 10, count: 2, rate: 2 / 10 })
  assert.equal(report.totals.observed_lead_acceptances, 3)
  const during = await funnelReport(db, G, { now: T0 + 500, env: { DAZL_ENV: 'production' } })
  assert.equal(during.totals.observed_lead_acceptances, 0)
  assert.equal(report.totals.first_draft_decision.count, 0)
  assert.doesNotMatch(JSON.stringify(report), /private feedback|@dazl-fixture/)
  const earlier = await funnelReport(db, G, { now: T0 + 800, env: { DAZL_ENV: 'production' } })
  assert.equal(earlier.totals.observed_lead_acceptances, 3)
  assert.equal(earlier.totals.first_lead_accepted.eligible, 0)
})

bothEngines('#2254 count distinct owners per active rejection reason, without exposing notes or crediting rejected leads', async ({ db }) => {
  const { rejectLead, releaseLead } = await import('../lib/scan/feedback.ts')
  const owner = 'feedback-owner'
  await user(db, owner, 'private-owner@dazl-fixture.co', T0)
  const job = await play(db, owner, T0, { verified: 4, usable: 4 })
  const lead = job + '-u0'
  const mark = await markUseful(db, owner, lead, owner, (T0 + 610) * 1000)
  await record(db, { tenantId: owner, actorId: owner, action: 'pipeline.accepted', resourceType: 'lead', resourceId: lead,
    summary: { version: mark.row.version, actor_role: 'owner' } }, T0 + 610)
  for (const [i, reason] of ['wrong_location', 'wrong_location', 'competitor', 'wrong_industry'].entries()) {
    const id = job + '-u' + i
    const r = await rejectLead(db, owner, id, { actorId: owner, reason, note: 'private rationale' }, (T0 + 700) * 1000)
    assert.equal(r.status, 'rejected')
    await record(db, { tenantId: owner, actorId: owner, action: 'pipeline.quarantined', resourceType: 'lead', resourceId: id,
      summary: { actor_role: i === 2 ? 'operator' : 'owner', version: i === 3 ? 999 : r.feedback.version, feedback_reason: reason } }, T0 + 701)
  }
  const report = async (at: number) => (await funnelReport(db, G, { now: T0 + at, env: { DAZL_ENV: 'production' } })).totals
  assert.equal((await report(620)).observed_lead_acceptances, 1)
  assert.equal((await report(700)).observed_lead_rejections, 0)
  const current = await report(900)
  assert.equal(current.observed_lead_acceptances, 0)
  assert.equal(current.observed_lead_rejections, 1)
  assert.equal(current.rejection_reasons.wrong_location, 1)
  assert.equal(current.rejection_reasons.competitor, 0)
  assert.equal(current.rejection_reasons.wrong_industry, 0)
  assert.doesNotMatch(JSON.stringify(current), /private rationale|feedback-owner|@dazl-fixture/)
  for (let i = 0; i < 2; i++) await releaseLead(db, owner, job + '-u' + i, (T0 + 950) * 1000)
  assert.equal((await report(1000)).observed_lead_rejections, 0)
  assert.equal((await report(1000)).observed_lead_acceptances, 1)
  assert.equal((await report(900)).observed_lead_rejections, 1)
})
