import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addEnrichment } from '../lib/connectors/store.ts'
import { ownSiteBuyerRows } from './helpers/own-site-buyer.ts'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { listCampaigns, nextAction } from '../lib/outreach/campaigns.ts'
import { campaignStatus } from '../lib/run-status.ts'
import { setQuarantine } from '../lib/scan/quarantine.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { leadEvidenceState, draftBlockReason, manualDraftBlockReason, approveBlockReason, sendBlockReason, saveSettings, approve } from '../lib/outreach/service.ts'
import { PAGE_PROVEN_EMAIL_LABEL, ROLE_NOT_CONFIRMED } from '../lib/discover/card.ts'

function setup() {
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  return db
}
let t = 1000
// Jobs start running: the schema's triggers accept leads only then, and only running -> done/failed afterwards.
function job(db: Database.Database, user: string, id: string, query: string, o: { candidates?: number; test?: boolean } = {}) {
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, status, candidates, created_at) VALUES (?, ?, 'x', ?, ?, ?, 'running', ?, ?)")
    .run(id, user, o.test ? 'test only' : '(from request)', o.test ? 'test only' : '-', query, o.candidates ?? null, t++)
}
const finish = (db: Database.Database, id: string) => db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(id)
function lead(db: Database.Database, jobId: string, id: string, o: { confidence?: number | null; excerpt?: string | null; review?: string | null; confirmed?: number | null; contact?: string | null; quarantined?: number | null; purged?: number | null } = {}) {
  db.prepare("INSERT INTO leads (id, scan_job_id, company, signal, source_url, confidence, evidence_excerpt, review_reason, human_confirmed_at, contact, quarantined_at, evidence_purged_at) VALUES (?, ?, 'Co', 'opened an office', 'https://news.example/x', ?, ?, ?, ?, ?, ?, ?)")
    .run(id, jobId, o.confidence === undefined ? 80 : o.confidence, o.excerpt === undefined ? 'Co opened an office' : o.excerpt, o.review ?? null, o.confirmed ?? null, o.contact ?? null, o.quarantined ?? null, o.purged ?? null)
}
function msg(db: Database.Database, tenant: string, leadId: string, status: string) {
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status) VALUES (?, ?, ?, 'a@b.example', 'Hello', 'A body that is long enough to pass the check.', ?)").run(`m-${leadId}`, tenant, leadId, status)
}

test('one row per search with every stage counted from that search only', () => {
  const db = setup()
  job(db, 'A', 'j1', 'Dental owners in Ohio', { candidates: 9 })
  lead(db, 'j1', 'l1', { contact: 'hello@one.example' })               // source-checked, contact, drafted
  lead(db, 'j1', 'l2', { contact: 'hi@two.example' })                  // source-checked, contact, sent
  lead(db, 'j1', 'l3', { confidence: null, excerpt: null, review: 'quote_unconfirmed' }) // needs review
  for (const r of ownSiteBuyerRows('three.example')) addEnrichment(db, 'A', 'l3', r) // #1037: its own site names its buyer, so a review can make it ready
  lead(db, 'j1', 'l4', { confidence: null, excerpt: null, review: null, confirmed: 5, contact: 'x@four.example' }) // confirmed by you, no email yet
  lead(db, 'j1', 'l5', { quarantined: 7, contact: 'q@five.example' })  // rejected
  msg(db, 'A', 'l1', 'draft'); msg(db, 'A', 'l2', 'sent')
  db.prepare("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, lead_id, from_email, excerpt, classification, received_at) VALUES ('g1','A','t1','l2','a@b.example','yes please','positive',1)").run()
  // Another tenant's job and data never appear.
  db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES ('s1','A','l2','m-l2','a@b.example','active')").run()
  job(db, 'B', 'jb', 'B search'); lead(db, 'jb', 'lb', { contact: 'b@b.example' }); msg(db, 'B', 'lb', 'draft')
  db.prepare("INSERT INTO sequences (id, tenant_id, lead_id, message_id, to_email, status) VALUES ('sb','B','lb','m-lb','b@b.example','stopped')").run()
  // Test fixtures and imports without a query are not campaigns.
  job(db, 'A', 'jt', 'fixture', { test: true })
  for (const id of ['j1', 'jb', 'jt']) finish(db, id)
  const [c, ...rest] = listCampaigns(db, 'A')
  assert.equal(rest.length, 0)
  assert.deepEqual({ ...c, created_at: 0 }, {
    id: 'j1', query: 'Dental owners in Ohio', status: 'done', error: null, created_at: 0,
    discovery: { candidates: 9, leads: 5 },
    qualification: { sourceChecked: 2, confirmedByYou: 1, needsReview: 1, research: 0, unverified: 0, held: 2, heldResearch: 0, heldResearchSourceChecked: 0, rejected: 1, heldByChecks: 0 },
    contact: { withContact: 3, readyWithContact: 0, draftable: 1 }, // A stored recipient and a draftable lead do not prove a mailbox.
    outreach: { drafts: 1, approved: 0, sent: 1, draftsReady: 0, draftsSetup: 0, draftsHeld: 1, approvedReady: 0, approvedSetup: 0, approvedHeld: 0 },
    sequence: { active: 1, stopped: 0 },
    reply: { replied: 1, interested: 1, bounced: 0, optOuts: 0 },
    next: { label: 'Check 1 lead that needs your review', href: '/app/leads?job_id=j1' },
  })
  // A test send on a real lead is a fixture, never counted (Instinct #341).
  db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, test) VALUES ('m-test', 'A', 'l4', 'a@b.example', 'Hello', 'A body that is long enough to pass the check.', 'sent', 1)").run()
  assert.deepEqual([listCampaigns(db, 'A')[0].outreach.drafts, listCampaigns(db, 'A')[0].outreach.sent], [1, 1], 'the test send on l4 is not counted')
  assert.equal(listCampaigns(db, 'B')[0].outreach.drafts, 1)
  assert.equal(listCampaigns(db, 'B')[0].reply.interested, 0)
  assert.deepEqual(listCampaigns(db, 'B')[0].sequence, { active: 0, stopped: 1 })
})

test('next action follows the pipeline order and never skips a gate', () => {
  const base = { id: 'j', query: 'q', status: 'done', error: null, created_at: 0, discovery: { candidates: 3, leads: 3 }, qualification: { sourceChecked: 3, confirmedByYou: 0, needsReview: 0, research: 0, unverified: 0, held: 0, heldResearch: 0, heldResearchSourceChecked: 0, rejected: 0 }, contact: { withContact: 3, readyWithContact: 0, draftable: 0 }, outreach: { drafts: 0, approved: 0, sent: 0, draftsReady: 0, draftsSetup: 0, draftsHeld: 0, approvedReady: 0, approvedSetup: 0, approvedHeld: 0 }, sequence: { active: 0, stopped: 0 }, reply: { replied: 0, interested: 0, bounced: 0, optOuts: 0 } }
  const at = (o: object, undrafted = 0) => nextAction({ ...base, ...o } as typeof base, undrafted)
  assert.deepEqual(at({ status: 'running' }), { label: 'Search still running', href: '/app/leads?job_id=j' })
  assert.deepEqual(at({ status: 'failed', error: 'cancelled' }).label, 'Search cancelled. Run it again if you still want it')
  assert.equal(at({ status: 'failed', error: 'no_candidates' }).label, 'Search failed. Open it to see why')
  const o = (x: object) => ({ outreach: { ...base.outreach, ...x } })
  assert.equal(at({ qualification: { ...base.qualification, needsReview: 2 }, ...o({ drafts: 4, draftsReady: 4 }) }).label, 'Check 2 leads that need your review', 'review comes before drafts')
  assert.deepEqual(at(o({ drafts: 2, draftsReady: 2, approved: 1, approvedReady: 1 })), { label: 'Review and approve 2 drafts', href: '/app/outreach' })
  assert.deepEqual(at(o({ approved: 1, approvedReady: 1 })), { label: 'Send 1 approved email', href: '/app/outreach' })
  assert.deepEqual(at(o({ drafts: 1, draftsSetup: 1 })), { label: 'Add your sender details and connect Gmail to continue 1 email', href: '/app' })
  // Stored drafts/approvals the gates refuse are never recommended for approval or sending.
  assert.deepEqual(at(o({ drafts: 2, draftsHeld: 2 })), { label: '2 emails are held: open Outreach to see why', href: '/app/outreach' })
  assert.deepEqual(at(o({ approved: 1, approvedHeld: 1 })), { label: '1 email is held: open Outreach to see why', href: '/app/outreach' })
  assert.deepEqual(at({ reply: { ...base.reply, interested: 2 } }), { label: 'Answer 2 interested replies', href: '/app/inbox' })
  assert.deepEqual(at({}, 3), { label: 'Write a message to 3 leads', href: '/app/leads?job_id=j' })
  assert.deepEqual(at({ qualification: { ...base.qualification, held: 2 }, ...o({ drafts: 2, draftsHeld: 2 }) }), { label: 'Review the source of 2 leads to confirm timing', href: '/app/leads?job_id=j' }, 'held drafts point to the hold, not to approval')
  assert.deepEqual(at({ qualification: { ...base.qualification, unverified: 1 } }), { label: 'Check 1 unverified lead against their sources', href: '/app/leads?job_id=j' }, 'unverified leads are a research step, never "nothing waiting"')
  assert.deepEqual(at({ discovery: { candidates: 0, leads: 0 } }), { label: 'No leads from this search. Try a broader one', href: '/app/leads' })
  assert.deepEqual(at({}), { label: 'Nothing waiting on you', href: null })
  assert.deepEqual(at({ qualification: { ...base.qualification, sourceChecked: 0, rejected: 3 } }), { label: 'None passed: every lead was rejected. Try a broader search', href: '/app/leads' }, 'rejected leads never leave "nothing waiting"')
})

// #350: the scan recorded 1 source-checked lead; the user then rejected it. Every surface of the card (status, tooltip,
// funnel, next step) must follow the lead as it is now, and a fresh read (a reload) must say the same.
test('rejecting the last lead turns the card into "none passed" on every surface, from a fresh read', async () => {
  const db = setup()
  const J = 'c'.repeat(24)
  job(db, 'A', J, 'Dental practices in a big city - opening a new location', { candidates: 1 })
  lead(db, J, 'only', { contact: 'hi@one.example' })
  finish(db, J)
  // What the scan recorded when it finished (the history read): 1 found, 1 source-checked.
  const recorded = { id: J, status: 'done', error: null, candidates: 1, verified: 1, needs_review: 0, dropped: 0, lead_count: 1 }
  const card = () => campaignStatus(listCampaigns(db, 'A')[0], recorded as never)
  const before = card()
  assert.deepEqual([before.run?.group, before.run?.tag], ['results', 'Leads found'])
  assert.equal(before.run?.label, '1 lead found: 1 source-checked, 0 confirmed by you, 0 need your review, 0 rejected')
  assert.notEqual(before.next.label, 'None passed: every lead was rejected. Try a broader search')

  assert.equal((await setQuarantine(sqliteDb(db), 'A', 'only', 'quarantine', 'Rejected: Not a fit')).status, 'quarantined')
  const after = card()
  assert.deepEqual([after.run?.group, after.run?.tag], ['no_match', 'None passed'], 'status')
  assert.equal(after.run?.label, 'None passed: you rejected the 1 lead this search found', 'tooltip: never the scan-time "1 source-checked"')
  assert.deepEqual([after.discovery.leads, after.qualification.sourceChecked, after.qualification.rejected, after.contact.withContact], [1, 0, 1, 0], 'funnel')
  assert.deepEqual(after.next, { label: 'Try a broader search', href: '/app/leads' }, 'next step')
  // Without a history record the row still says none passed, from its own counts.
  assert.equal(listCampaigns(db, 'A')[0].next.label, 'None passed: every lead was rejected. Try a broader search')
  // Releasing it brings the run back.
  await setQuarantine(sqliteDb(db), 'A', 'only', 'release')
  assert.equal(card().run?.tag, 'Leads found')
})

// Instinct #239: qualification and "ready to draft" come from the same evidence state and draft gate as the server.
test('legacy no-excerpt, purged, confirmed and verified leads are counted exactly as the server gates see them', () => {
  const db = setup()
  job(db, 'A', 'j1', 'Controls')
  lead(db, 'j1', 'legacy', { confidence: 90, excerpt: null, contact: 'hello@legacy.example' })   // confidence + contact, no excerpt
  lead(db, 'j1', 'purged', { contact: 'hello@purged.example', purged: 1 })                      // excerpt kept, copied page purged
  lead(db, 'j1', 'confirmed', { confidence: null, excerpt: null, confirmed: 5, contact: 'pat@confirmed.example' })
  lead(db, 'j1', 'verified', { contact: 'hi@verified.example' })                                 // machine-verified, timing not yet reviewed
  finish(db, 'j1')
  // The canonical server functions for each row (draftBlockReason is createDraft's first refusal; the legacy row is
  // also unverified, so it stays refused even after a timing review).
  assert.deepEqual(['legacy', 'purged', 'confirmed', 'verified'].map(id => leadEvidenceState(db, 'A', id)), ['unverified', 'machine', 'human', 'machine'])
  assert.deepEqual(['legacy', 'purged', 'confirmed', 'verified'].map(id => draftBlockReason(db, 'A', id)), ['lead_currentness_unconfirmed', 'lead_currentness_unconfirmed', null, 'lead_currentness_unconfirmed'])
  const [c] = listCampaigns(db, 'A')
  assert.deepEqual(c.qualification, { sourceChecked: 2, confirmedByYou: 1, needsReview: 0, research: 0, unverified: 1, held: 2, heldResearch: 0, heldResearchSourceChecked: 0, rejected: 0, heldByChecks: 0 })
  assert.equal(c.contact.withContact, 4, 'a stored contact is shown as a contact')
  // Only the lead the draft gate accepts counts as ready: the legacy row with a contact does not.
  assert.deepEqual(c.next, { label: 'Write a message to 1 lead', href: '/app/leads?job_id=j1' })
  // Once that one is drafted, the next step is the timing review the gate is holding, never a draft.
  msg(db, 'A', 'confirmed', 'draft'); db.prepare("UPDATE outreach_messages SET status = 'sent' WHERE lead_id = 'confirmed'").run()
  assert.deepEqual(listCampaigns(db, 'A')[0].next, { label: 'Review the source of 2 leads to confirm timing', href: '/app/leads?job_id=j1' })
})

// Instinct #239 (60176be): a stored draft count is not approval eligibility. Drafts and approved emails are classified by
// the real approve/send gates (approveBlockReason / sendBlockReason).
test('approve and send are recommended only when their gates accept; setup and held are told apart', () => {
  const db = setup()
  const next = (id: string) => listCampaigns(db, 'A').find(c => c.id === id)!
  // H: a machine-verified lead whose timing is not confirmed yet, with a stored draft, on a fully set-up account.
  job(db, 'A', 'jH', 'Held'); lead(db, 'jH', 'h1', { contact: 'hi@held.example' }); finish(db, 'jH'); msg(db, 'A', 'h1', 'draft')
  // C: a lead you confirmed, with a stored draft; the account has no sender details and no Gmail yet.
  job(db, 'A', 'jC', 'Confirmed'); lead(db, 'jC', 'c1', { confidence: null, excerpt: null, confirmed: 5, contact: 'hi@conf.example' }); finish(db, 'jC'); msg(db, 'A', 'c1', 'draft')
  assert.equal(approveBlockReason(db, 'A', 'm-c1'), 'sender_identity_missing')
  assert.equal(approveBlockReason(db, 'A', 'm-c1', { skipAccount: true }), null)
  assert.equal(approveBlockReason(db, 'A', 'm-h1', { skipAccount: true }), 'lead_currentness_unconfirmed')
  assert.deepEqual(next('jC').next, { label: 'Add your sender details and connect Gmail to continue 1 email', href: '/app' })
  assert.equal(next('jH').outreach.draftsHeld, 1, 'a held lead is held even while setup is also missing')
  // Set up the account: sender details and a connected Gmail.
  saveSettings(db, 'A', { sender_name: 'Dana', postal_address: '1 Main St, Columbus OH 43004' })
  db.prepare("INSERT INTO gmail_accounts (tenant_id, email, refresh_ct, status) VALUES ('A', 'me@example.test', 'x', 'active')").run()
  assert.deepEqual(next('jH').next, { label: 'Review the source of 1 lead to confirm timing', href: '/app/leads?job_id=jH' }, 'never "approve" for a held draft')
  assert.deepEqual(next('jC').outreach, { drafts: 1, approved: 0, sent: 0, draftsReady: 1, draftsSetup: 0, draftsHeld: 0, approvedReady: 0, approvedSetup: 0, approvedHeld: 0 })
  assert.deepEqual(next('jC').next, { label: 'Review and approve 1 draft', href: '/app/outreach' })
  approve(db, 'A', 'm-c1')
  assert.equal(sendBlockReason(db, 'A', 'm-c1'), null)
  assert.deepEqual(next('jC').next, { label: 'Send 1 approved email', href: '/app/outreach' })
  // The confirmation is withdrawn after approval: the send gate refuses, so sending is never recommended.
  db.prepare("UPDATE leads SET human_confirmed_at = NULL WHERE id = 'c1'").run()
  assert.notEqual(sendBlockReason(db, 'A', 'm-c1'), null)
  assert.deepEqual(next('jC').outreach.approvedHeld, 1)
  assert.doesNotMatch(next('jC').next.label, /send|approve/i)
})

// Instinct #239 (15e2948): skipAccount skips only sender/Gmail, never the daily cap. Missing setup plus an exhausted cap
// is held (the cap refuses too), never "waiting on setup".
test('missing setup plus an exhausted daily cap counts as held, not setup', () => {
  const db = setup()
  job(db, 'A', 'jX', 'Cap'); lead(db, 'jX', 'x1', { confidence: null, excerpt: null, confirmed: 5, contact: 'hi@cap.example' }); finish(db, 'jX'); msg(db, 'A', 'x1', 'draft')
  saveSettings(db, 'A', { sender_name: 'Dana', postal_address: '1 Main St, Columbus OH 43004' })
  db.prepare("INSERT INTO gmail_accounts (tenant_id, email, refresh_ct, status) VALUES ('A', 'me@example.test', 'x', 'active')").run()
  approve(db, 'A', 'm-x1')
  // 20 sends in the last 24 hours exhaust the shared cap; then sender details and Gmail go away.
  const now = Math.floor(Date.now() / 1000)
  for (let i = 0; i < 20; i++) db.prepare("INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, claimed_at, sent_at) VALUES (?, 'A', ?, ?, 'Hello', 'A body that is long enough to pass the check.', 'sent', ?, ?)").run(`s${i}`, `sent-lead-${i}`, `p${i}@example.test`, now, now)
  db.prepare("DELETE FROM outreach_settings WHERE tenant_id = 'A'").run()
  db.prepare("DELETE FROM gmail_accounts WHERE tenant_id = 'A'").run()
  assert.equal(sendBlockReason(db, 'A', 'm-x1'), 'sender_identity_missing')
  assert.equal(sendBlockReason(db, 'A', 'm-x1', { skipAccount: true }), 'daily_cap', 'the cap is checked even when the account checks are skipped')
  const c = listCampaigns(db, 'A').find(x => x.id === 'jX')!
  assert.deepEqual([c.outreach.approvedReady, c.outreach.approvedSetup, c.outreach.approvedHeld], [0, 0, 1])
  assert.doesNotMatch(c.next.label, /sender details|connect Gmail|send/i)
})

// #683 round 3 (council): heldResearch is a held subset of EITHER sourceChecked or confirmedByYou - a lead confirmed
// out of an uncheckable hold is confirmedByYou, not sourceChecked (the "Keep as research" flow). A one-line reader
// (Home's plays list, readiness.ts) must subtract only the sourceChecked-only slice, never heldResearch as a whole,
// or an unrelated clean source-checked lead gets wrongly hidden. heldResearchSourceChecked carries that split.
test('heldResearchSourceChecked is the sourceChecked-only slice of heldResearch, never the confirmedByYou one', () => {
  const db = setup()
  job(db, 'A', 'j1', 'Dental owners in Ohio')
  // (a plain machine lead with no timing proof set up is held too (currentnessHeld's timingProofGap fallback), but
  // NOT for an uncheckable reason - so it stays out of heldResearch entirely, unlike the other two below.)
  lead(db, 'j1', 'clean', {})                                                     // machine-verified, held only by the unproven-timing fallback
  lead(db, 'j1', 'gate-machine', { review: 'counterparty_signal' })               // machine-verified AND held for an uncheckable reason
  lead(db, 'j1', 'gate-human', { confidence: null, excerpt: null, confirmed: 5, review: 'counterparty_signal' }) // confirmed by you AND held for an uncheckable reason
  finish(db, 'j1')
  const [c] = listCampaigns(db, 'A')
  assert.deepEqual(c.qualification, { sourceChecked: 2, confirmedByYou: 1, needsReview: 0, research: 0, unverified: 0, held: 3, heldResearch: 2, heldResearchSourceChecked: 1, rejected: 0, heldByChecks: 0 })
})

// #1062 (council on #1475): heldByChecks counts every lead a company-first scan's final checks hold - the run page's held count - and each is
// inside research or heldResearch. The held-by-checks step names them all; the research step counts only the OTHER research-only leads.
test('next action: leads held by the final checks are named in full, other research-only leads apart', () => {
  const base = { id: 'j', query: 'q', status: 'done', error: null, created_at: 0, discovery: { candidates: 3, leads: 3 }, qualification: { sourceChecked: 0, confirmedByYou: 0, needsReview: 0, research: 0, unverified: 0, held: 0, heldResearch: 0, heldResearchSourceChecked: 0, rejected: 0, heldByChecks: 0 }, contact: { withContact: 0, readyWithContact: 0, draftable: 0 }, outreach: { drafts: 0, approved: 0, sent: 0, draftsReady: 0, draftsSetup: 0, draftsHeld: 0, approvedReady: 0, approvedSetup: 0, approvedHeld: 0 }, sequence: { active: 0, stopped: 0 }, reply: { replied: 0, interested: 0, bounced: 0, optOuts: 0 } }
  const at = (q: object) => nextAction({ ...base, qualification: { ...base.qualification, ...q } }, 0)
  // the prod shape (2593ed95): 3 held by the final checks, 2 of which the other checks already called research - all 3 are named
  assert.equal(at({ research: 2, heldResearch: 1, heldByChecks: 3 }).label, '3 leads are held by checks (read-only): open the run to see why')
  // one held lead plus one other research-only lead: the research step counts only the other one
  assert.equal(at({ research: 2, heldByChecks: 1 }).label, '1 research-only lead: checking it cannot make it ready. Change the search')
  // no other research: the held-by-checks step
  assert.equal(at({ research: 1, heldByChecks: 1 }).label, '1 lead is held by checks (read-only): open the run to see why')
})

test('#1571 and #2012: Campaigns counts a published discovery address only with routing evidence owned by the search workspace', t => {
  const db = setup()
  t.after(() => db.close())
  job(db, 'A', 'jd', 'dental clinics in Toronto')
  lead(db, 'jd', 'd-mail'); lead(db, 'jd', 'd-none'); lead(db, 'jd', 'old-mail')
  db.prepare("UPDATE leads SET source_kind = 'discover', name = 'Dana Ruiz' WHERE id IN ('d-mail', 'd-none')").run()
  const address = 'dana.ruiz@co.example'
  const mail = (tenant: string, leadId: string) => addEnrichment(db, tenant, leadId, { connector: 'discover', kind: 'email', value: address, label: 'email verified on source page', confidence: null, source_url: 'https://co.example/contact', source_date: '2026-11-22', retrieved_at: 1 })
  mail('A', 'd-mail')
  mail('A', 'old-mail')
  mail('B', 'd-none')
  addEnrichment(db, 'B', 'd-none', acceptedMailbox(address))
  addEnrichment(db, 'A', 'old-mail', acceptedMailbox(address))
  finish(db, 'jd')
  const contacts = () => listCampaigns(db, 'A').find(x => x.id === 'jd')!.contact
  assert.equal(contacts().withContact, 0, 'proof-held leads do not count as contacts')
  const day = new Date().toISOString().slice(0, 10)
  db.prepare("UPDATE leads SET event_date = ?, company_domain = 'co.example', fit = 4, why = 'Co opened a second office downtown this month.' WHERE scan_job_id = 'jd'").run(day)
  assert.equal(contacts().withContact, 0, 'publication alone does not count; foreign and legacy discovery evidence also do not count')
  addEnrichment(db, 'A', 'd-mail', acceptedMailbox(address))
  assert.equal(contacts().withContact, 1, 'only the discovery lead with this workspace’s accepted mailbox counts')
})

test('#1583: Campaigns does not recommend drafts to assistants or people without a confirmed buyer role', t => {
  const db = setup()
  t.after(() => db.close())
  job(db, 'A', 'jd', 'Accounting firms hiring a senior accountant')
  const domain = 'birchwoodtax.example'
  const source = `https://${domain}/team`
  const now = Math.floor(Date.now() / 1000)
  const day = new Date(now * 1000).toISOString().slice(0, 10)
  for (const [id, name, title, label, address] of [
    ['assistant', 'Dana Ruiz', 'Executive Assistant', 'named on a public page', `dana.ruiz@${domain}`],
    ['unknown-role', 'Priya Nair', '', ROLE_NOT_CONFIRMED, `priya.nair@${domain}`],
  ]) {
    const signal = 'Birchwood Tax is hiring a senior accountant for its new office.'
    lead(db, 'jd', id, { confidence: 85, excerpt: signal })
    db.prepare("UPDATE leads SET source_kind = 'discover', company = 'Birchwood Tax', name = ?, company_domain = ?, signal = ?, event_date = ?, event_date_proof = 'page_bound', fit = 4, intent = 4 WHERE id = ?").run(name, domain, signal, day, id)
    const stored = { connector: 'discover', confidence: null, source_url: source, source_date: day, retrieved_at: now }
    addEnrichment(db, 'A', id, { ...stored, kind: 'person', value: [name, title].filter(Boolean).join(', '), label })
    addEnrichment(db, 'A', id, { ...stored, kind: 'email', value: address, label: PAGE_PROVEN_EMAIL_LABEL })
    addEnrichment(db, 'A', id, acceptedMailbox(address, now))
  }
  finish(db, 'jd')
  const campaign = listCampaigns(db, 'A').find(c => c.id === 'jd')!
  assert.equal(campaign.contact.draftable, 0)
  assert.doesNotMatch(campaign.next.label, /^(Write a message|Approve) /)
  assert.deepEqual(['assistant', 'unknown-role'].map(id => manualDraftBlockReason(db, 'A', id)), [null, null], 'these recommendations do not control manual outreach')
})

// A profile alone does not count as a Ready email contact.
test('discovery leads with only a personal or company LinkedIn profile do not count as Ready', () => {
  const db = setup()
  job(db, 'A', 'jl', 'dental clinics in Toronto')
  lead(db, 'jl', 'l-profile'); lead(db, 'jl', 'l-company'); lead(db, 'jl', 'l-noperson')
  db.prepare("UPDATE leads SET source_kind = 'discover', event_date = '2026-11-10' WHERE scan_job_id = 'jl'").run()   // dated: an undated lead is held whatever its contact (#1238)
  const row = (leadId: string, kind: string, value: string) => addEnrichment(db, 'A', leadId, { connector: 'discover', kind, value, label: kind === 'email' ? 'email verified on source page' : 'x', confidence: null, source_url: 'https://co.example/team', source_date: '2026-11-22', retrieved_at: 1 })
  row('l-profile', 'person', 'Dana Ruiz, Practice Owner'); row('l-profile', 'linkedin', 'https://www.linkedin.com/in/dana-ruiz/')
  row('l-company', 'person', 'Sam Patel, Owner'); row('l-company', 'linkedin', 'https://www.linkedin.com/company/co/')
  row('l-noperson', 'linkedin', 'https://www.linkedin.com/in/someone/')
  finish(db, 'jl')
  assert.equal(listCampaigns(db, 'A').find(x => x.id === 'jl')!.contact.withContact, 0)
})

test('#2012 checklist counts a crawled named buyer mailbox only after an exact check', () => {
  const db = setup()
  try {
    job(db, 'A', 'email-check', 'Businesses opening a new office')
    lead(db, 'email-check', 'restricted', { confirmed: 5, contact: 'support@one.example' })
    lead(db, 'email-check', 'refused', { confirmed: 5, contact: 'buyer@two.example' })
    lead(db, 'email-check', 'published', { confirmed: 5 })
    lead(db, 'email-check', 'also-published', { confirmed: 5, contact: 'dana.reyes@four.example' })
    const day = new Date(Date.now() - 86400_000).toISOString().slice(0, 10)
    for (const [id, domain] of [['published', 'three.example'], ['also-published', 'four.example']]) {
      db.prepare("UPDATE leads SET company_domain = ?, event_date = ?, event_date_proof = 'page_bound' WHERE id = ?").run(domain, day, id)
      for (const row of ownSiteBuyerRows(domain)) addEnrichment(db, 'A', id, row)
    }
    const evidence = { label: null, confidence: null, source_date: day, retrieved_at: 1 }
    addEnrichment(db, 'A', 'refused', {
      ...evidence, connector: 'scan:deliverability', kind: 'deliverability',
      value: 'buyer@two.example|rejected', source_url: 'https://two.example/contact',
    })
    addEnrichment(db, 'A', 'published', {
      ...evidence, connector: 'sitecrawl', kind: 'email',
      value: 'dana.reyes@three.example', source_url: 'https://three.example/contact',
    })
    finish(db, 'email-check')
    addEnrichment(db, 'A', 'published', acceptedMailbox('dana.reyes@three.example'))
    assert.equal(listCampaigns(db, 'A')[0].contact.readyWithContact, 1)
  } finally {
    db.close()
  }
})
