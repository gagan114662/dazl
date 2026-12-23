import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { addEnrichment, enrichmentsForLeads } from '../lib/connectors/store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { discoverHeat, discoverProfileFit, discoverRequestReply, discoverState } from '../lib/discover/card.ts'
import { discoverJobCounts } from '../lib/discover/state-db.ts'
import { previewSplit } from '../lib/journey.ts'
import { heldState, researchTip } from '../lib/lead-state.ts'
import { campaignDetail } from '../lib/outreach/campaign-detail.ts'
import { currentnessHeld, currentnessHeldFromRow, currentnessRowsForJob, leadWindowHeld } from '../lib/outreach/currentness.ts'
import { historyCampaigns, listCampaigns } from '../lib/outreach/campaigns.ts'
import { withCopyOut } from '../lib/outreach/copy-out.ts'
import { approve, approveBlockReason, copyOutBlockReason, createDraft, discoverDraftHold, listMessages, markSentManually, OutreachError, saveSettings, sendBlockReason, sendMessage, type Deps } from '../lib/outreach/service.ts'
import { approveSequence, createSequence, runSequences } from '../lib/outreach/sequences.ts'
import { completeOAuth, GMAIL_READ_SCOPE, startOAuth } from '../lib/gmail/oauth.ts'
import { acceptReadConsent } from '../lib/outreach/replies.ts'
import { reviewAction } from '../lib/scan/review-action.ts'
import { confirmLeadReview } from '../lib/scan/review-confirm.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { windowNotice } from '../lib/scan/window-notice.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { claimKeyedJob, runJob } from '../lib/scan/runner.ts'
import { createQueryJob, listLeads } from '../lib/scan/store.ts'

const tenant = 'research-fixture'
const scan = 'a'.repeat(24)
const mailbox = 'lee@publisher.example'
const day = new Date(Date.now() - 86400_000).toISOString().slice(0, 10)

function fixture(t: { after(fn: () => void): void }) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  db.prepare(`INSERT INTO scan_jobs
    (id, user_id, business_name, industry, location, query, status, seller)
    VALUES (?, ?, 'Workspace', 'services', '-', 'Companies opening another site', 'running', 'Commercial fit-outs')`).run(scan, tenant)

  for (const [id, company, proof] of [
    ['index-dated', 'Publisher', null],
    ['page-dated', 'Operator', 'page_bound'],
  ] as const) {
    db.prepare(`INSERT INTO leads
      (id, scan_job_id, name, company, company_domain, signal, source_url, evidence_excerpt,
       event_date, event_date_proof, date_status, timing_note, source_kind, score, confidence, fit, intent)
      VALUES (?, ?, 'Lee Rivera', ?, ?, 'Opening another site', ?, 'Opening another site',
        ?, ?, ?, ?, 'discover', 85, 85, 4, 4)`)
      .run(id, scan, company, `${company.toLowerCase()}.example`, `https://${company.toLowerCase()}.example/news`,
        day, proof, 'unverified', proof ? null : 'The page prints no date. This is the day the search index dates the page.')
    const enrich = (kind: string, value: string) => addEnrichment(db, tenant, id, {
      // 4fb339bc: Ready by email needs the address verified on its source page
      connector: 'discover', kind, value, label: kind === 'email' && proof ? 'email verified on source page' : null, confidence: null,
      source_url: `https://${company.toLowerCase()}.example/team`, source_date: day, retrieved_at: 1,
    })
    enrich('person', 'Lee Rivera, Owner')
    if (proof) {
      const address = `lee.rivera@${company.toLowerCase()}.example`
      enrich('email', address)
      addEnrichment(db, tenant, id, acceptedMailbox(address))
    } else enrich('email', mailbox)
  }
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(scan)
  return db
}

test('index-only date is research on the card', t => {
  const db = fixture(t)
  const rows = listLeads(db, tenant, scan, 20, true) as (Parameters<typeof heldState>[0] & { id: string })[]
  const enrichments = enrichmentsForLeads(db, tenant, rows.map(row => row.id))
  const cards = rows.map(row => ({ ...row, enrichments: enrichments[row.id] ?? [] }))
  const index = cards.find(card => card.id === 'index-dated')
  assert.ok(index)
  assert.equal(heldState(index)?.state, 'research')
  assert.equal(leadCardSummary(index as Parameters<typeof leadCardSummary>[0]).approve.ok, false)
  assert.equal(cards.filter(card => !heldState(card)).length, 1)
})

test('the scan and past scans count the index-only lead as research and the dated lead as Ready', async t => {
  const db = fixture(t)
  // ready_request: the public-request bucket (2f09b552)
  const expected = { found: 2, ready: 1, ready_email: 1, ready_linkedin: 0, ready_request: 0, no_contact: 0, research: 1, rejected: 0, review: 0 }
  assert.deepEqual(await discoverJobCounts(sqliteDb(db), tenant, scan), expected)
  assert.deepEqual((await historyCampaigns(db, sqliteDb(db), tenant, [scan]))[0].qualification.discover, expected)
})

test('research-only lead cannot create a manual draft', t => {
  const db = fixture(t)
  assert.throws(() => createDraft(db, tenant, 'index-dated', 'Workspace', { manual: true }),
    (error: unknown) => error instanceof OutreachError && error.code === 'lead_currentness_unconfirmed')
  assert.equal(db.prepare('SELECT count(*) FROM outreach_messages').pluck().get(), 0)
})

test('an existing draft is held if its lead has only an index date', t => {
  const db = fixture(t)
  db.prepare(`INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body)
    VALUES ('saved-draft', ?, 'index-dated', ?, 'Opening a site', 'A saved draft for an opening that was never dated on the page.')`)
    .run(tenant, mailbox)
  assert.equal(approveBlockReason(db, tenant, 'saved-draft', { skipAccount: true }), 'lead_currentness_unconfirmed')
})

test('a dated lead that becomes research only cannot approve its existing draft', async t => {
  const db = fixture(t)
  const id = createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true })
  assert.equal(approveBlockReason(db, tenant, id, { skipAccount: true }), null)

  db.prepare("UPDATE leads SET review_reason = 'public_sector_non_buyer' WHERE id = ?").run('page-dated')

  const rows = listLeads(db, tenant, scan, 20, true) as (Parameters<typeof leadCardSummary>[0] & { id: string })[]
  const enrichments = enrichmentsForLeads(db, tenant, rows.map(row => row.id))
  const cards = rows.map(row => ({ ...row, enrichments: enrichments[row.id] ?? [] }))
  const reclassified = cards.find(card => card.id === 'page-dated')
  assert.ok(reclassified)
  assert.equal(heldState(reclassified)?.state, 'research')
  assert.equal(leadCardSummary(reclassified).approve.ok, false)
  const counts = await discoverJobCounts(sqliteDb(db), tenant, scan)
  assert.equal(counts?.ready, cards.filter(card => !heldState(card)).length)
  assert.equal(counts?.research, 2)
  assert.equal(approveBlockReason(db, tenant, id, { skipAccount: true }), 'lead_currentness_unconfirmed')
})


// A saved draft follows its lead's state as the card and the counts read it, whatever made the lead research only or sent it back
// to review after the draft was made: its fit grade, its specific reason, or its proof page.
const laterHolds: [string, string, 'research' | 'review', string][] = [
  ['graded not a fit', 'UPDATE leads SET fit = 1 WHERE id = ?', 'research', 'lead_research_only'],
  ['fit grade missing', 'UPDATE leads SET fit = NULL WHERE id = ?', 'research', 'lead_research_only'],
  ['no specific reason', "UPDATE leads SET signal = 'Expanding', why = NULL WHERE id = ?", 'research', 'lead_research_only'],
  ['proof page back in review', "UPDATE leads SET review_reason = 'quote_unconfirmed' WHERE id = ?", 'review', 'lead_needs_review'],
]
const cardOf = (db: Database.Database, id: string) => {
  const rows = listLeads(db, tenant, scan, 20, true) as (Parameters<typeof leadCardSummary>[0] & { id: string })[]
  const row = rows.find(r => r.id === id)
  assert.ok(row)
  return { ...row, enrichments: enrichmentsForLeads(db, tenant, [id])[id] ?? [] }
}
const sender = (db: Database.Database) => saveSettings(db, tenant, { sender_name: 'Pat Example', postal_address: '100 Example Road, Exampletown EX 00000' })
const words = (db: Database.Database, id: string) => db.prepare('SELECT status, subject, body FROM outreach_messages WHERE id = ?').get(id)

for (const [cause, change, state, code] of laterHolds) {
  test(`a saved draft cannot be approved once its lead is ${state === 'review' ? 'back in review' : 'research only'}: ${cause}`, async t => {
    const db = fixture(t)
    sender(db)
    const id = createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true })
    assert.equal(approveBlockReason(db, tenant, id, { copyOut: true }), null)
    const before = words(db, id)

    db.prepare(change).run('page-dated')

    const card = cardOf(db, 'page-dated')
    assert.equal(heldState(card)?.state, state)
    assert.equal(leadCardSummary(card).approve.ok, false)
    assert.equal((await discoverJobCounts(sqliteDb(db), tenant, scan))?.[state], state === 'research' ? 2 : 1)
    assert.equal(approveBlockReason(db, tenant, id, { copyOut: true }), code)
    for (const copyOut of [false, true]) {
      assert.throws(() => approve(db, tenant, id, false, { copyOut }), (e: unknown) => e instanceof OutreachError && e.code === (copyOut ? code : 'gmail_not_connected'))
    }
    // Outreach hides Approve for exactly this reason and keeps the words.
    assert.equal(listMessages(db, tenant).find(m => m.id === id)?.approval_hold, code)
    assert.deepEqual(words(db, id), before)
  })
}

test('an approved draft whose lead turns research only is not copied out, recorded as sent or sent, until the lead is Ready again', async t => {
  const db = fixture(t)
  sender(db)
  const id = createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true })
  approve(db, tenant, id, false, { copyOut: true })
  assert.equal(copyOutBlockReason(db, tenant, id), null)
  const rev = (db.prepare('SELECT words_rev FROM outreach_messages WHERE id = ?').get(id) as { words_rev: number }).words_rev

  db.prepare('UPDATE leads SET fit = 1 WHERE id = ?').run('page-dated')

  assert.equal(heldState(cardOf(db, 'page-dated'))?.state, 'research')
  assert.equal(copyOutBlockReason(db, tenant, id), 'lead_research_only')
  const view = (await withCopyOut(db, tenant, listMessages(db, tenant))).messages.find(m => m.id === id)
  assert.deepEqual(view?.copy_out, { held: 'lead_research_only' })
  await assert.rejects(markSentManually(db, tenant, id, { wordsRev: rev }), (e: unknown) => e instanceof OutreachError && e.code === 'lead_research_only')
  await assert.rejects(markSentManually(db, tenant, id, { wordsRev: rev, whatsapp: '+15550100000' }), (e: unknown) => e instanceof OutreachError && e.code === 'lead_research_only')
  assert.equal(sendBlockReason(db, tenant, id, { skipAccount: true }), 'lead_research_only')
  assert.equal((words(db, id) as { status: string }).status, 'approved')

  db.prepare('UPDATE leads SET fit = 4 WHERE id = ?').run('page-dated')
  assert.equal(copyOutBlockReason(db, tenant, id), null)

  db.prepare("UPDATE leads SET review_reason = 'quote_unconfirmed' WHERE id = ?").run('page-dated')
  assert.equal(heldState(cardOf(db, 'page-dated'))?.state, 'review')
  assert.equal(copyOutBlockReason(db, tenant, id), 'lead_needs_review')
  assert.deepEqual((await withCopyOut(db, tenant, listMessages(db, tenant))).messages.find(m => m.id === id)?.copy_out, { held: 'lead_needs_review' })
  await assert.rejects(markSentManually(db, tenant, id, { wordsRev: rev }), (e: unknown) => e instanceof OutreachError && e.code === 'lead_needs_review')
  assert.equal(sendBlockReason(db, tenant, id, { skipAccount: true }), 'lead_needs_review')
  assert.equal((words(db, id) as { status: string }).status, 'approved')
})

// A connected mailbox whose token refresh can run a change first, so a test can move the lead between the first checks and the hand-off.
async function connectedMailbox(db: Database.Database) {
  sender(db)
  acceptReadConsent(db, tenant)
  const master = randomBytes(32), now = Math.floor(Date.now() / 1000)
  const env = { GOOGLE_CLIENT_ID: 'client', GOOGLE_CLIENT_SECRET: 'secret', PUBLIC_BASE_URL: 'https://app.test' }
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 })
  const state = new URL(startOAuth(db, tenant, { env, now })).searchParams.get('state')!
  await completeOAuth(db, tenant, 'c', state, { env, master, now, fetchImpl: (async () => json({ refresh_token: 'test-token', scope: `https://www.googleapis.com/auth/gmail.send ${GMAIL_READ_SCOPE}`, id_token: 'x.' + Buffer.from(JSON.stringify({ email: 'pat@workspace.example', email_verified: true })).toString('base64url') + '.y' })) as typeof fetch })
  const box = { duringRefresh: null as (() => void) | null, sent: [] as string[] }
  const deps = {
    env, master, now,
    fetchImpl: (async (u: unknown) => {
      if (String(u).includes('oauth2')) { box.duringRefresh?.(); return json({ access_token: 'at' }) }
      return json({ messages: [] })
    }) as typeof fetch,
    sendFn: (async (_t: string, raw: string) => { box.sent.push(raw); return { id: `gm${box.sent.length}`, threadId: 'thread-1' } }) as Deps['sendFn'],
  }
  return { box, deps }
}

test('a lead that turns research only while the mailbox token refreshes stops the send at the last recheck, and the Ready lead then sends', async t => {
  const db = fixture(t)
  const { box, deps } = await connectedMailbox(db)
  const id = createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true })
  db.prepare('UPDATE leads SET fit = 1 WHERE id = ?').run('page-dated')
  assert.throws(() => approve(db, tenant, id), (e: unknown) => e instanceof OutreachError && e.code === 'lead_research_only')
  db.prepare('UPDATE leads SET fit = 4 WHERE id = ?').run('page-dated')
  approve(db, tenant, id)

  box.duringRefresh = () => db.prepare('UPDATE leads SET fit = 1 WHERE id = ?').run('page-dated')
  assert.equal(sendBlockReason(db, tenant, id), null)
  await assert.rejects(sendMessage(db, tenant, id, deps), (e: unknown) => e instanceof OutreachError && e.code === 'lead_research_only')
  assert.equal(box.sent.length, 0)
  assert.deepEqual(db.prepare('SELECT status, error, sent_at FROM outreach_messages WHERE id = ?').get(id), { status: 'approved', error: 'lead_research_only', sent_at: null })

  box.duringRefresh = null
  db.prepare('UPDATE leads SET fit = 4 WHERE id = ?').run('page-dated')
  assert.equal(await sendMessage(db, tenant, id, deps), 'sent')
  assert.equal(box.sent.length, 1)
})

test('a sequence whose lead turns research only or goes back to review holds its later steps, before the claim and after the token refresh, and sends them once the lead is Ready', async t => {
  const db = fixture(t)
  const { box, deps } = await connectedMailbox(db)
  const run = { ...deps, flags: { SEQUENCES_ENABLED: '1' } }
  const id = createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true })
  const seq = createSequence(db, tenant, id, { businessName: 'Workspace' })
  approveSequence(db, tenant, seq, m => approve(db, tenant, m, true), deps.now)
  assert.equal(await sendMessage(db, tenant, id, deps), 'sent')
  await runSequences(db, tenant, 'Workspace', { ...run, now: deps.now + 1 })
  const steps = () => db.prepare('SELECT step, subject, body, approved_hash, status, claimed_at FROM sequence_steps WHERE sequence_id = ? ORDER BY step').all(seq)
  const sequence = () => db.prepare('SELECT status, stop_reason FROM sequences WHERE id = ?').get(seq)
  const kept = steps(), active = sequence()
  const stepTwo = deps.now + 4 * 86400
  // Step 2 waits for a fresh reply read (store.ts replySafetyStale); the scheduler records that read, not runSequences.
  db.prepare("INSERT INTO scheduler_progress (tenant_id, kind, last_attempt_at, last_success_at, last_outcome, consecutive_failures) VALUES (?, 'reply_sync', ?, ?, 'success', 0)").run(tenant, stepTwo, stepTwo)

  for (const [change, undo] of [
    ['UPDATE leads SET fit = 1 WHERE id = ?', 'UPDATE leads SET fit = 4 WHERE id = ?'],
    ["UPDATE leads SET review_reason = 'quote_unconfirmed' WHERE id = ?", 'UPDATE leads SET review_reason = NULL WHERE id = ?'],
  ]) {
    db.prepare(change).run('page-dated')
    assert.ok(discoverDraftHold(db, tenant, 'page-dated'))
    let refreshes = 0
    box.duringRefresh = () => { refreshes++ }
    const before = await runSequences(db, tenant, 'Workspace', { ...run, now: stepTwo })
    assert.equal(refreshes, 1)
    assert.equal(before.sent, 0)
    assert.deepEqual(steps(), kept)
    assert.deepEqual(sequence(), active)
    db.prepare(undo).run('page-dated')

    // The reply read refreshes the token first; the second refresh is the one for step 2, after its claim.
    refreshes = 0
    box.duringRefresh = () => { if (++refreshes === 2) db.prepare(change).run('page-dated') }
    const after = await runSequences(db, tenant, 'Workspace', { ...run, now: stepTwo })
    box.duringRefresh = null
    assert.equal(refreshes, 2)
    assert.equal(after.sent, 0)
    assert.deepEqual(steps(), kept)
    assert.deepEqual(sequence(), active)
    db.prepare(undo).run('page-dated')
  }
  assert.equal(box.sent.length, 1)

  assert.equal((await runSequences(db, tenant, 'Workspace', { ...run, now: stepTwo })).sent, 1)
  assert.equal(box.sent.length, 2)
})

test('the hold reads discovery leads only: a lead from another kind of search keeps its own checks', t => {
  const db = fixture(t)
  db.prepare("UPDATE leads SET review_reason = 'quote_unconfirmed' WHERE id = ?").run('page-dated')
  assert.equal(discoverDraftHold(db, tenant, 'page-dated'), 'lead_needs_review')
  db.prepare("UPDATE leads SET source_kind = 'scan' WHERE id = ?").run('page-dated')
  assert.equal(discoverDraftHold(db, tenant, 'page-dated'), null)
  assert.equal(discoverDraftHold(db, 'another-workspace', 'index-dated'), null)
})


test('a historical confirmation cannot make a research-only draft look Ready', async t => {
  const db = fixture(t)
  const id = createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true })
  assert.equal(approveBlockReason(db, tenant, id, { skipAccount: true }), null)

  db.prepare("UPDATE leads SET review_reason = 'public_sector_non_buyer' WHERE id = ?").run('page-dated')
  const store = sqliteDb(db)
  assert.equal(await confirmLeadReview(store, tenant, 'page-dated'), true)
  assert.equal(approveBlockReason(db, tenant, id, { skipAccount: true }), 'lead_currentness_unconfirmed')

  const rows = listLeads(db, tenant, scan, 20, true) as (Parameters<typeof leadCardSummary>[0] & { id: string })[]
  const enrichments = enrichmentsForLeads(db, tenant, rows.map(row => row.id))
  const cards = rows.map(row => ({ ...row, enrichments: enrichments[row.id] ?? [] }))
  const lead = cards.find(card => card.id === 'page-dated')
  assert.ok(lead)
  const counts = await discoverJobCounts(store, tenant, scan)
  assert.deepEqual({
    state: heldState(lead)?.state,
    approvable: leadCardSummary(lead).approve.ok,
    ready: counts?.ready,
    research: counts?.research,
  }, { state: 'research', approvable: false, ready: 0, research: 2 })
})

test('Home explains the original hold after a Research-only lead is confirmed', async t => {
  const db = fixture(t)
  db.prepare("UPDATE leads SET review_reason = 'job_closed' WHERE id = ?").run('page-dated')
  assert.equal(await confirmLeadReview(sqliteDb(db), tenant, 'page-dated'), true)

  const rows = listLeads(db, tenant, scan, 20, true) as Parameters<typeof previewSplit>[0]
  const lead = rows.find(row => row.id === 'page-dated')
  assert.ok(lead)
  const { research } = previewSplit([lead])
  assert.match(researchTip(research.map(item => item.cause)), /The opening is closed[.]/)
})

// #198. A strong profile match may stand in for a reason date only on an unrestricted search.
const ago = (days: number) => new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10)
function strongMatch(db: Database.Database, lead = 'page-dated') {
  addEnrichment(db, tenant, lead, {
    connector: 'discover', kind: 'qualification', value: 'MATCH 98/100: Commercial expansion', label: null, confidence: null,
    source_url: 'https://operator.example/news', source_date: day, retrieved_at: 2,
  })
}

test('a window blocks new drafts and existing approvals after an ordinary source confirmation, even for a MATCH 98', async t => {
  const db = fixture(t)
  strongMatch(db)
  const message = createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true })
  assert.equal(approveBlockReason(db, tenant, message, { skipAccount: true }), null)
  db.prepare("UPDATE scan_jobs SET query = query || ' in the past 7 days' WHERE id = ?").run(scan)
  db.prepare("UPDATE leads SET event_date = ?, review_reason = 'source_review_required' WHERE id = ?").run(ago(11), 'page-dated')
  assert.equal(await confirmLeadReview(sqliteDb(db), tenant, 'page-dated'), true)
  for (const date of [ago(11), null, '2026-02-30', ago(-1)]) {
    db.prepare('UPDATE leads SET event_date = ? WHERE id = ?').run(date, 'page-dated')
    const row = currentnessRowsForJob(db, tenant, scan, ['page-dated']).get('page-dated')
    assert.ok(row?.human_confirmed_at)
    assert.equal(leadWindowHeld(db, tenant, 'page-dated'), true)
    assert.equal(currentnessHeldFromRow(row, new Date(), () => false, () => false), true, String(date))
    assert.equal(approveBlockReason(db, tenant, message, { skipAccount: true }), 'lead_currentness_unconfirmed')
  }
  db.prepare('DELETE FROM outreach_messages WHERE id = ?').run(message)
  assert.throws(() => createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true }),
    (error: unknown) => error instanceof OutreachError && error.code === 'lead_currentness_unconfirmed')
  assert.equal(db.prepare('SELECT count(*) FROM outreach_messages').pluck().get(), 0)
})

test('hard window on a card overrides a recent-looking date and MATCH, including manual LinkedIn and reply actions', t => {
  const db = fixture(t)
  strongMatch(db)
  db.prepare("UPDATE leads SET event_date = ? WHERE id = 'page-dated'").run(ago(10))
  const row = (listLeads(db, tenant, scan, 20, true) as (Parameters<typeof leadCardSummary>[0] & { id: string })[]).find(r => r.id === 'page-dated')
  assert.ok(row)
  const enrichments = enrichmentsForLeads(db, tenant, [row.id])[row.id]
  const card = { ...row, enrichments, window_held: true, source_kind: 'discover' }
  assert.equal(heldState(card)?.cause, 'older')
  assert.equal(discoverHeat(card), null)
  const decision = leadCardSummary(card).approve
  assert.equal(decision.ok, false)
  if (!decision.ok) {
    assert.match(decision.reason, /window/i)
    assert.ok(decision.reason.includes(card.event_date!))
  }
  const missingDate = { ...card, event_date: null }
  assert.equal(heldState(missingDate)?.cause, 'undated')
  assert.equal(discoverProfileFit(missingDate), false)
  const profile = { ...enrichments[0], kind: 'linkedin', value: 'https://www.linkedin.com/in/example-owner' }
  const withProfile = { ...card, enrichments: [...enrichments, profile] }
  assert.ok(leadCardSummary({ ...withProfile, window_held: false }).linkedin)
  assert.equal(leadCardSummary(withProfile).linkedin, null)
  const post = { ...card, enrichments: [{ ...profile, kind: 'request_reply', value: 'Reply on the post' }] }
  assert.equal(discoverState({ ...post, window_held: false }), 'ready_request')
  assert.equal(discoverState(post), 'research')
  assert.equal(discoverRequestReply(post), null)
})

test('stored windows reach all counts, including the cutoff day and a MATCH whose only date comes from the index', async t => {
  const db = fixture(t)
  const store = sqliteDb(db)
  strongMatch(db)
  strongMatch(db, 'index-dated')
  db.prepare('UPDATE scan_jobs SET icp = ? WHERE id = ?').run(JSON.stringify({ window_days: 7 }), scan)
  const check = async (ready: number) => {
    const counts = { found: 2, ready, ready_email: ready, ready_linkedin: 0, ready_request: 0, no_contact: 0, research: 2 - ready, rejected: 0, review: 0 }
    assert.deepEqual(await discoverJobCounts(store, tenant, scan), counts)
    assert.deepEqual((await historyCampaigns(db, store, tenant, [scan]))[0].qualification.discover, counts)
    assert.deepEqual(listCampaigns(db, tenant)[0].qualification.discover, counts)
    const detail = await campaignDetail(store, tenant, scan)
    assert.equal(detail?.leads.filter(l => l.window_held && l.discover_state === 'research').length, 2 - ready)
    assert.equal(await discoverJobCounts(store, 'someone-else', scan), null)
  }
  db.prepare("UPDATE leads SET event_date = ? WHERE id = 'page-dated'").run(ago(7))
  await check(1)
  assert.equal(leadWindowHeld(db, tenant, 'index-dated'), true)
  assert.equal(currentnessHeld(db, tenant, 'index-dated'), true)
  db.prepare("UPDATE leads SET event_date = ? WHERE id = 'page-dated'").run(ago(8))
  await check(0)
  const rows = listLeads(db, tenant, scan, 20, true) as Parameters<typeof windowNotice>[0]
  const indexed = rows.find(row => row.timing_note)
  assert.ok(indexed)
  assert.match(reviewAction({ ...indexed, window_held: true }).hint, /no valid event date/)
  const notice = windowNotice(rows, 7)
  assert.deepEqual([notice?.older, notice?.noDate], [1, 1])
})

test('an unrestricted undated MATCH keeps its existing profile-fit status, while a query-only window holds it', async t => {
  const db = fixture(t)
  strongMatch(db)
  db.prepare("UPDATE leads SET event_date = NULL WHERE id = 'page-dated'").run()
  // #1592: the fixture's own request asks for an opening, which an undated match does not answer
  assert.equal((await discoverJobCounts(sqliteDb(db), tenant, scan))?.ready, 0)
  assert.equal(currentnessHeld(db, tenant, 'page-dated'), true)
  db.prepare("UPDATE scan_jobs SET query = 'Companies with several sites' WHERE id = ?").run(scan)
  assert.equal((await discoverJobCounts(sqliteDb(db), tenant, scan))?.ready, 1)
  assert.equal(currentnessHeld(db, tenant, 'page-dated'), false)
  // #1710: a lead the card shows as Ready on profile fit can be drafted; the window below still holds it.
  assert.doesNotThrow(() => createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true }))
  db.prepare("UPDATE scan_jobs SET query = query || ' in the past 90 days' WHERE id = ?").run(scan)
  assert.equal((await discoverJobCounts(sqliteDb(db), tenant, scan))?.ready, 0)
  assert.equal(currentnessHeld(db, tenant, 'page-dated'), true)
  assert.throws(() => createDraft(db, tenant, 'page-dated', 'Workspace', { manual: true }),
    (error: unknown) => error instanceof OutreachError && error.code === 'lead_currentness_unconfirmed')
})

test('active discovery persists the requested window for display and keeps an edited window on the reviewed profile', async t => {
  const db = fixture(t)
  const master = randomBytes(32)
  saveKey(db, tenant, 'anthropic', 'sk-ant-fixture', master)
  const query = 'Independent clinics opening a location in the past 90 days'
  const profile = { summary: 'Independent clinics expanding', who: ['Owner'], industries: [], sizes: [], where: [], signals: [], exclude: ['Chains'] }
  for (const icp of [null, profile, { ...profile, window_days: 30 }]) {
    const id = createQueryJob(db, tenant, { query, icp: icp && JSON.stringify(icp), icpReviewed: !!icp })
    const job = claimKeyedJob(db, id)
    assert.ok(job)
    assert.equal(await runJob(db, job, {
      master, discover: true, enrichImpl: null, leadEngine: null,
      discoverImpl: async () => ({
        leads: [], seen: [], stop: 'end_turn', model: 'claude-opus-5-5', note: null,
        usage: { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 },
      }),
    }), 'done')
    const saved = db.prepare('SELECT icp, icp_inferred FROM scan_jobs WHERE id = ?').get(id) as { icp: string; icp_inferred: number }
    assert.equal(saved.icp_inferred, icp ? 4 : 2)
    const stored = JSON.parse(saved.icp)
    assert.equal(stored.window_days, icp && 'window_days' in icp ? icp.window_days : 90)
    assert.deepEqual(stored.exclude, icp?.exclude ?? [])
    assert.equal(stored.summary, icp?.summary ?? query)
  }
})
