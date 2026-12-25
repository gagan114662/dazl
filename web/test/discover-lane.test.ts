import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flushModelOutcomes } from '../lib/ops/model-credential.ts'
import { setScanFailureReporter } from '../lib/scan/failure-report.ts'
import { effectiveStatus, type EnrichFields } from '../lib/scan/enrichment.ts'
import { Resolver } from 'node:dns/promises'
// The Claude discovery lane inside a real scan job (lib/scan/runner.ts runDiscoverLane): the leads the loop returns are stored, the
// ones whose proof names the company are READY the way Home and the Leads page decide it, and the rest go to review. The loop itself
// is replaced by a canned answer; invented companies only, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { randomBytes } from 'node:crypto'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { createQueryJob, listLeads, reapStaleRunningJobs } from '../lib/scan/store.ts'
import { claimKeyedJob, discoverLaneEnabled, runJob, streamDiscoveryLeadProgress } from '../lib/scan/runner.ts'
import { addEnrichment, enrichmentsForLeads } from '../lib/connectors/store.ts'
import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
import { leadHoldReason, timingOptsFor } from '../lib/outreach/lead-hold.ts'
import { checkLead } from '../lib/discover/check.ts'
import type { DiscoverInput, DiscoverResult, DiscoveredLead } from '../lib/discover/agent.ts'
import { COMPANY_INBOX_LABEL, discoverApprove, discoverContact, discoverEmailLabel } from '../lib/discover/card.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const lead = (o: Partial<DiscoveredLead>): DiscoveredLead => ({ company: 'Northwind Dental', domain: 'northwind-dental.example', signal: 'Opening a second clinic', signal_date: '2026-10-14', evidence_url: 'https://news.example/northwind', evidence_quote: 'Northwind Dental will open its second clinic', person: 'Dana Ruiz', title: 'Practice Owner', person_source_url: 'https://northwind-dental.example/team', linkedin_url: null, email: null, email_source_url: null, confidence: 'high', why: 'expanding', ...o })

const proofJudgeYes: typeof fetch = async input => {
  if (String(input) !== 'https://api.anthropic.com/v1/messages') return new Response(null, { status: 403 })
  return Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }],
    usage: { input_tokens: 0, output_tokens: 0 } })
}

test('the lane runs for an ordinary request on the workspace\'s own Anthropic key, and only then', () => {
  const job = { query: 'dental clinics expanding', csv_domain: null, watch_id: null, funded_by: 'user' }
  assert.equal(discoverLaneEnabled(job, 'anthropic', {}), true)
  assert.equal(discoverLaneEnabled(job, 'anthropic', { DAZL_DISCOVER_LANE: '0' }), false, 'the switch turns it off')
  assert.equal(discoverLaneEnabled(job, 'openai', {}), false)
  assert.equal(discoverLaneEnabled({ ...job, funded_by: 'trial' }, 'anthropic', {}), false, 'a free-trial scan with no stated reserve cannot use the lane (the scan then ends as not available, #1435)')
  assert.equal(discoverLaneEnabled({ ...job, funded_by: 'trial' }, 'anthropic', {}, 0.2), false, 'a trial reserve too small for any run cannot use the lane (the scan then ends as not available, #1435)')
  assert.equal(discoverLaneEnabled({ ...job, funded_by: 'trial' }, 'anthropic', {}, 0.3), true, 'the current US$0.30 trial scan uses the lane, at its smallest budget')
  assert.equal(discoverLaneEnabled({ ...job, csv_domain: 'acme.example' }, 'anthropic', {}), false)
  assert.equal(discoverLaneEnabled({ ...job, watch_id: 'w1' }, 'anthropic', {}), true, 'a play that runs again uses the lane too')
})

for (const rejection of ['IGNORE', "ABORT, 'cannot record progress'"]) test(`#1910 #2251 Discovery never publishes done when the website pass cannot be marked pending (${rejection})`, async t => {
  const previous = process.env.SITECRAWL_ENABLED
  process.env.SITECRAWL_ENABLED = '1'
  const db = new Database(':memory:')
  const faults: string[] = []
  const restore = setScanFailureReporter(event => { faults.push(event.code) })
  t.after(async () => {
    restore()
    await flushModelOutcomes()
    db.close()
    if (previous === undefined) delete process.env.SITECRAWL_ENABLED
    else process.env.SITECRAWL_ENABLED = previous
  })
  migrateAllSqlite(db)
  const master = randomBytes(32)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'dentists in Oakville' })
  const job = claimKeyedJob(db, id)
  assert.ok(job)
  db.exec(`CREATE TEMP TRIGGER reject_marker BEFORE UPDATE OF enrich_started_at ON scan_jobs
    WHEN NEW.status = 'done' AND NEW.enrich_started_at IS NOT NULL AND NEW.enrich_finished_at IS NULL
    BEGIN SELECT RAISE(${rejection}); END`)
  const item = lead({ evidence_url: 'https://northwind-dental.example/team' })
  const page = 'On 14 October 2026 Northwind Dental will open its second clinic in Oakville. Dana Ruiz, Practice Owner.'
  let runs = 0, crawls = 0
  const result = await runJob(db, job, {
    master, discover: true, enrichImpl: null, fetchImpl: proofJudgeYes,
    discoverImpl: async () => ({
      leads: runs++ ? [] : [item],
      seen: [{ url: item.evidence_url, title: item.company, page_age: null, text: page }],
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 },
      stop: 'end_turn', model: 'claude-opus-5-5', note: null,
    }),
    crawlGet: async url => { crawls++; return { status: 403, body: '', finalUrl: url } },
  })
  assert.equal(result, 'failed')
  assert.equal(crawls, 0, 'no website pass without a committed marker')
  assert.deepEqual(faults, ['discovery_save_failed'])
  assert.deepEqual(db.prepare('SELECT status, error, enrich_started_at FROM scan_jobs WHERE id = ?').get(id),
    { status: 'failed', error: 'discovery_save_failed', enrich_started_at: null })
  assert.equal(db.prepare('SELECT count(*) FROM leads WHERE scan_job_id = ?').pluck().get(id), 1)
})

test('a scan through the lane: undated leads stay in research even when their source also needs checking; the person and website are kept', async () => {
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'Dental clinics in a city opening a new location', seller: 'Clinic fit-out contractor' })
  const job = claimKeyedJob(db, id)
  assert.ok(job)
  const canned: DiscoverResult = {
    leads: [
      lead({}),
      lead({ company: 'Harbour Smiles', signal: 'Opening a new location', domain: null, evidence_url: 'https://harboursmiles.example/news', evidence_quote: 'Harbour Smiles is opening a new location', signal_date: null, person: null, title: null, person_source_url: null, confidence: 'medium' }),
      lead({ company: 'Ghost Dental', evidence_url: 'https://nowhere.example/ghost' }),
    ],
    seen: [
      { url: 'https://news.example/northwind', title: 'Northwind Dental', page_age: null, text: 'On 14 October 2026 Northwind Dental will open its second clinic downtown.' },
      { url: 'https://harboursmiles.example/news', title: 'News', page_age: null, text: 'Harbour Smiles is opening a new location this year.' },
    ],
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 }, stop: 'end_turn', model: 'claude-opus-5-5', note: null,
  }
  const asked: DiscoverInput[] = []
  const blocked = proofJudgeYes   // dazl's own read of the unseen proof fails
  const result = await runJob(db, job!, { master, fetchImpl: blocked, discover: true, discoverImpl: async input => { asked.push(input); return asked.length === 1 ? canned : { ...canned, leads: [], seen: [] } },
    // the second pass fills the website of the lead that had none, and costs a little more
    enrichImpl: async leads => ({ leads: leads.map(l => l.company === 'Harbour Smiles' ? { ...l, domain: 'harboursmiles.example' } : l), usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.011 }, seen: [], enriched: 1 }) })
  assert.equal(result, 'done')
  assert.deepEqual(asked[0], { query: 'Dental clinics in a city opening a new location', offer: 'Clinic fit-out contractor' }, 'the request and the offer go to the loop as written')
  assert.deepEqual([asked[1]?.exclude, asked[1]?.excludeAccounts], [undefined, [
    { company: 'Northwind Dental', company_domain: 'northwind-dental.example' },
    { company: 'Harbour Smiles', company_domain: null },
    { company: 'Ghost Dental', company_domain: 'northwind-dental.example' },
  ]], 'the second pass carries known sites without excluding namesakes')
  assert.equal(asked.length, 2)
  const j = db.prepare('SELECT status, error, candidates, verified, needs_review, query, icp FROM scan_jobs WHERE id = ?').get(id) as { status: string; error: string | null; candidates: number; verified: number; needs_review: number; query: string; icp: string | null }
  assert.deepEqual([j.status, j.error, j.candidates, j.verified, j.needs_review], ['done', null, 3, 2, 1])
  const leads = listLeads(db, 'T', id, 50, false) as (Record<string, unknown> & { id: string; company: string })[]
  const enr = enrichmentsForLeads(db, 'T', leads.map(l => l.id)) as Record<string, { kind: string; value: string; source_url: string }[]>
  const why = (company: string) => { const l = leads.find(x => x.company === company)!; return leadHoldReason(db, 'T', l, enr[l.id] ?? [], timingOptsFor(j), new Date()) }
  // #1238: Home calls a lead ready only when an action is available for it (Approve, or Message on LinkedIn: lib/discover/card.ts discoverState).
  // Both leads are still saved and listed on the Leads page (found in `leads` above); Home used to count both as ready with no action for either.
  assert.equal(why('Northwind Dental'), 'no contact found yet', 'confirmed and dated, with a named person but no address or profile of theirs: not ready yet')
  // #2198 (owner decision): Ready needs a date, so the undated buyer is held for timing again (cb85356d had made it no_contact)
  // #1592: the request asks for an opening, so an undated one is named as that, never as a time window the person did not set
  assert.equal(why('Harbour Smiles'), 'no event found', 'no date: its Approve is off, so Home does not call it ready')
  assert.equal(why('Ghost Dental'), 'no event found', 'a proof page the run never saw and dazl could not read is not shown as ready')
  const nw = leads.find(l => l.company === 'Northwind Dental')!
  assert.deepEqual([nw.source_kind, nw.company_domain, nw.event_date, nw.event_date_proof, nw.name], ['discover', 'northwind-dental.example', '2026-10-14', 'page_bound', 'Dana Ruiz'])
  assert.deepEqual(enr[nw.id].filter(e => e.kind === 'person').map(e => [e.value, e.source_url]), [['Dana Ruiz, Practice Owner', 'https://northwind-dental.example/team']])
  const spend = db.prepare("SELECT kind, status, actual_usd FROM scan_spend_calls WHERE scan_job_id = ?").all(id) as { kind: string; status: string; actual_usd: number | null }[]
  assert.deepEqual(spend.map(s => [s.kind, s.actual_usd]), [['llm.anthropic.web_search', 0.099]], 'the run is reserved before the call and settled at what both search passes and the people pass cost')
  assert.equal(leads.find(l => l.company === 'Harbour Smiles')!.company_domain, 'harboursmiles.example', 'the second pass filled the empty website')
})

test('a request with its own lower limit gets the smaller search budget and never reserves more than its limit', async () => {
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'Dental clinics in a city opening a new location', seller: 'Clinic fit-out contractor', runBudget: JSON.stringify({ max_usd: 1 }) })
  const job = claimKeyedJob(db, id)
  const asked: Record<string, unknown>[] = []
  const empty: DiscoverResult = { leads: [], seen: [], usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.2 }, stop: 'end_turn', model: 'm', note: 'I ran out of searches before finding a dated expansion.' }
  assert.equal(await runJob(db, job!, { master, discover: true, enrichImpl: null, discoverImpl: async input => { asked.push(input as unknown as Record<string, unknown>); return empty } }), 'done')
  assert.deepEqual([asked[0].maxSearches, asked[0].maxFetches], [10, 8], 'US$1 of room is less than a full run: the smaller budget')
  const spend = db.prepare('SELECT reserve_usd, actual_usd FROM scan_spend_calls WHERE scan_job_id = ?').all(id) as { reserve_usd: number; actual_usd: number }[]
  assert.equal(spend.length, 1)
  assert.ok(spend[0].reserve_usd <= 1 && spend[0].actual_usd === 0.4, JSON.stringify(spend))   // two passes: the first found nothing
  // #1579 (production job 1569fa9c, 2026-11-24): a search that returned nothing saved no reason. The run report now carries the lane's
  // own account: the budget it ran with, how it stopped, what it returned and the engine's note.
  const saved = db.prepare('SELECT report FROM scan_run_report WHERE job_id = ?').get(id) as { report: string } | undefined
  assert.ok(saved, 'the run report was written')
  const told = (JSON.parse(saved.report) as { discover?: Record<string, unknown> }).discover
  assert.ok(told, 'the report has the discovery lane\'s account')
  assert.equal(told.budget, 'small')
  // GetFoolish/dazl-qa#16: the report states the reason-age limit in force and how many leads each date rule touched
  assert.deepEqual(told.reason_dates, { max_age_days: 365, stale: 0, date_uncertain: 0 })
  assert.equal(told.stop, 'end_turn')
  assert.equal(told.returned, 0)
  assert.equal(told.shown, 0)
  assert.equal(typeof told.searches, 'number')
  assert.match(String(told.note), /ran out of searches/)
})

test('a request limited to US$0.30 gets the smallest budget: five searches, no second pass', async () => {
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'Dental clinics in a city opening a new location', seller: 'Clinic fit-out contractor', runBudget: JSON.stringify({ max_usd: 0.3 }) })
  const job = claimKeyedJob(db, id)
  const asked: Record<string, unknown>[] = []
  const empty: DiscoverResult = { leads: [], seen: [], usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.15 }, stop: 'end_turn', model: 'm', note: null }
  assert.equal(await runJob(db, job!, { master, discover: true, enrichImpl: null, discoverImpl: async input => { asked.push(input as unknown as Record<string, unknown>); return empty } }), 'done')
  assert.deepEqual([asked.length, asked[0].maxSearches, asked[0].maxFetches], [1, 5, 4])
  const spend = db.prepare('SELECT reserve_usd, actual_usd FROM scan_spend_calls WHERE scan_job_id = ?').all(id) as { reserve_usd: number; actual_usd: number }[]
  assert.ok(spend.length === 1 && spend[0].reserve_usd <= 0.3 && spend[0].actual_usd === 0.15, JSON.stringify(spend))
})

// Production, 2026-11-23 (#1579): on the one workspace named by DAZL_COMPANY_FIRST_TENANT_ID, two paid searches found 7 and 5 leads
// through the lane and showed none. The request had been marked company-first when it was accepted, and every reader holds a marked
// scan's leads until that older rollout's own final checks pass, which the lane never runs. A scan the lane answered is the lane's.
test('a scan accepted as company-first and answered by the lane shows its leads: nothing is held by final checks that never run', async () => {
  const { markCompanyFirstBudget, hasCompanyFirstBudget } = await import('../lib/company-first/product-discovery.ts')
  const { listCampaignsNow } = await import('../lib/outreach/campaigns.ts')
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const before = process.env.DAZL_COMPANY_FIRST_TENANT_ID
  process.env.DAZL_COMPANY_FIRST_TENANT_ID = 'T'
  try {
    const db = new Database(':memory:')
    migrateAllSqlite(db)
    saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
    const id = createQueryJob(db, 'T', { query: 'Dental clinics in a city opening a new location', seller: 'Clinic fit-out contractor' })
    db.prepare('UPDATE scan_jobs SET run_budget = ? WHERE id = ?').run(markCompanyFirstBudget(null), id)
    const job = claimKeyedJob(db, id)
    assert.ok(job && hasCompanyFirstBudget(job.run_budget), 'the scan starts marked, as /api/scan marks it for this workspace')
    const canned: DiscoverResult = {
      leads: [lead({})],
      seen: [{ url: 'https://news.example/northwind', title: 'Northwind Dental', page_age: null, text: 'On 14 October 2026 Northwind Dental will open its second clinic downtown.' }],
      usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 }, stop: 'end_turn', model: 'claude-opus-5-5', note: null,
    }
    let n = 0
    const result = await runJob(db, job!, { master, fetchImpl: proofJudgeYes, discover: true,
      discoverImpl: async () => n++ === 0 ? canned : { ...canned, leads: [], seen: [] }, enrichImpl: null })
    assert.equal(result, 'done')
    const j = db.prepare('SELECT status, verified, run_budget FROM scan_jobs WHERE id = ?').get(id) as { status: string; verified: number; run_budget: string | null }
    assert.deepEqual([j.status, j.verified], ['done', 1])
    assert.equal(hasCompanyFirstBudget(j.run_budget), false, 'the finished scan is no longer marked for the older rollout')
    const c = (await listCampaignsNow(db, 'T')).find(x => x.id === id)!
    // #1238: the lead is counted by its one state. It names a person but no address or profile of theirs, so it is "no contact yet" - and still not held by checks
    assert.deepEqual([c.discovery.leads, c.qualification.noContact, c.qualification.heldByChecks, c.qualification.research], [1, 1, 0, 0], 'its lead is counted, not held')
  } finally { if (before === undefined) delete process.env.DAZL_COMPANY_FIRST_TENANT_ID; else process.env.DAZL_COMPANY_FIRST_TENANT_ID = before }
})

// Production 145d2eba, Quest's pass on #1579: a hiring request ("...hiring their first SDR or salesperson") returned 7 leads through the
// lane and every Approve was off: "A required check has not passed. Research only." The old engine's sales-hiring gate denies by default
// (a lead is usable only with a recorded pass of that gate), and the lane never runs that gate: its own proof check decides.
test('a hiring request answered by the lane is not held by the old sales-hiring gate, which never ran on it', async () => {
  const { requiredGateHeld, requiredGateHeldForJob } = await import('../lib/scan/held-state.ts')
  const { sqliteDb } = await import('../lib/db/client.ts')
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'B2B SaaS founders in the US and Canada hiring their first SDR or salesperson', seller: 'Outbound sales agency' })
  const job = claimKeyedJob(db, id)
  assert.ok(job)
  const canned: DiscoverResult = {
    leads: [lead({ company: 'Northwind Software', domain: 'northwind-software.example', signal: 'Hiring its first SDR', evidence_url: 'https://northwind-software.example/careers/sdr', evidence_quote: 'Northwind Software is hiring its first Sales Development Representative' })],
    seen: [{ url: 'https://northwind-software.example/careers/sdr', title: 'SDR', page_age: null, text: 'Posted 14 October 2026. Northwind Software is hiring its first Sales Development Representative.' }],
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 }, stop: 'end_turn', model: 'claude-opus-5-5', note: null,
  }
  let n = 0
  const result = await runJob(db, job!, { master, fetchImpl: proofJudgeYes, discover: true,
    discoverImpl: async () => n++ === 0 ? canned : { ...canned, leads: [], seen: [] }, enrichImpl: null })
  assert.equal(result, 'done')
  const rows = db.prepare('SELECT id, source_kind, review_reason, confidence FROM leads WHERE scan_job_id = ?').all(id) as { id: string; source_kind: string; review_reason: string | null; confidence: number | null }[]
  assert.deepEqual(rows.map(r => [r.source_kind, r.review_reason]), [['discover', null]], 'one confirmed lane lead')
  assert.equal(requiredGateHeld(db, 'T', rows[0].id), null, 'the draft guard does not hold it for a gate that never ran')
  assert.deepEqual([...await requiredGateHeldForJob(sqliteDb(db), 'T', id)], [], 'nor does the page reader')
  // the gate still holds a lead of the older engine on the same request: no recorded pass, default deny
  db.prepare("UPDATE leads SET source_kind = NULL WHERE id = ?").run(rows[0].id)
  assert.equal(requiredGateHeld(db, 'T', rows[0].id), 'sales_hiring_check_failed', 'an old-engine lead with no recorded pass stays held')
})

// Quest's lead score on production, 2026-11-24 (job 7e5605365113): 2 of 6 listed leads had a dead proof link (a 404, and a job
// board's "Job not found"). They were labelled, but still listed for the person to review, with a link that proves nothing.
test('a lead whose proof page is gone is dropped and counted, never listed; the others are kept', async () => {
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const db = new Database(':memory:')
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'Dental clinics in a city opening a new location', seller: 'Clinic fit-out contractor' })
  const job = claimKeyedJob(db, id)
  assert.ok(job)
  const canned: DiscoverResult = {
    leads: [
      lead({}),
      lead({ company: 'Gone Dental', domain: null, signal: 'Hiring a clinic manager', signal_date: null, evidence_url: 'https://jobs.example/gone-dental/1', evidence_quote: 'Gone Dental is hiring a clinic manager', person: null, title: null, person_source_url: null, confidence: 'medium' }),
    ],
    seen: [
      { url: 'https://news.example/northwind', title: 'Northwind Dental', page_age: null, text: 'On 14 October 2026 Northwind Dental will open its second clinic downtown.' },
      { url: 'https://jobs.example/gone-dental/1', title: 'Gone Dental', page_age: null, text: 'Gone Dental. Job not found.' },
    ],
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 }, stop: 'end_turn', model: 'claude-opus-5-5', note: null,
  }
  let calls = 0
  const blocked = proofJudgeYes
  assert.equal(await runJob(db, job!, { master, fetchImpl: blocked, discover: true, enrichImpl: null, discoverImpl: async () => (++calls === 1 ? canned : { ...canned, leads: [], seen: [] }) }), 'done')
  const leads = listLeads(db, 'T', id, 50, false) as (Record<string, unknown> & { company: string })[]
  assert.deepEqual(leads.map(l => l.company), ['Northwind Dental'], 'the lead with the dead proof link is not listed, for review or otherwise')
  const j = db.prepare('SELECT status, verified, needs_review, drop_reasons FROM scan_jobs WHERE id = ?').get(id) as { status: string; verified: number; needs_review: number; drop_reasons: string | null }
  assert.deepEqual([j.status, j.verified, j.needs_review], ['done', 1, 0])
  assert.equal((JSON.parse(j.drop_reasons ?? '{}') as Record<string, number>).page_not_found, 1, 'counted as dropped, with the reason the Leads page already words as "page no longer exists"')
})

for (const [alreadyNamed, mailbox] of [[false, 'office'], [false, 'dana.ruiz'], [true, 'dana.ruiz'], [true, 'info'], [true, 'office'], [true, 'geral'], [true, 'biuro'], [true, 'reception'], [true, 'alex.lee']] as const) test(
  alreadyNamed ? `Discovery matches a named dentist to the clinic contact (${mailbox})` : mailbox === 'dana.ruiz' ? 'Discovery starts contact enrichment and makes a proven named contact actionable'
    : 'Discovery starts contact enrichment and makes the clinic\'s shared inbox beside its named buyer actionable',
  async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-26T12:00:00Z'))
  const crawlSetting = process.env.SITECRAWL_ENABLED
  process.env.SITECRAWL_ENABLED = '1'
  t.after(() => {
    if (crawlSetting === undefined) delete process.env.SITECRAWL_ENABLED
    else process.env.SITECRAWL_ENABLED = crawlSetting
  })
  const master = randomBytes(32)
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const hasPersonalAddress = mailbox === 'dana.ruiz'
  const ownEvidence = alreadyNamed || hasPersonalAddress
  const dentist = mailbox === 'alex.lee' ? 'Alex Lee' : 'Dana Ruiz'
  const title = alreadyNamed ? 'Dentist' : 'Practice Manager'
  const place = ownEvidence ? 'Austin, TX' : 'Mississauga, ON'
  const id = createQueryJob(db, 'T', { query: 'Dentists in ' + place, seller: 'Dental supplies' })
  db.prepare('UPDATE scan_jobs SET icp = ?, icp_inferred = 1 WHERE id = ?').run(JSON.stringify({ who: [title], where: [place] }), id)
  const job = claimKeyedJob(db, id)
  assert.ok(job)
  const origin = 'https://ferndental.com'
  const evidence = ownEvidence ? origin + '/careers' : 'https://www.jobbank.gc.ca/jobsearch/jobposting/123456'
  const address = mailbox + '@ferndental.com'
  const company = 'Fern Dental'
  const signal = 'Hiring a Dental Receptionist'
  const quote = 'Fern Dental is hiring a Dental Receptionist in ' + place
  const found: DiscoverResult = {
    leads: [lead({ company, domain: ownEvidence ? 'ferndental.com' : null, evidence_url: evidence, evidence_quote: quote, signal, signal_date: '2026-11-20', person: alreadyNamed ? 'Dana Ruiz' : null, title: alreadyNamed ? title : null, person_source_url: alreadyNamed ? origin + '/team' : null })],
    seen: [{ url: evidence, title: company, page_age: null, text: 'Posted on November 20, 2026. ' + quote }],
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 3, requests: 1, usd: 0.044 },
    stop: 'end_turn', model: 'claude-opus-5-5', note: null,
  }
  const crawlRequests: string[] = []
  const pages: Record<string, string> = {
    [evidence]: '<html><body>' + quote + ' <a href="' + origin + '/">Fern Dental</a></body></html>',
    [origin + '/robots.txt']: 'User-agent: *\nAllow: /',
    [origin + '/']: '<html><body><h1>Fern Dental</h1><p>100 Example Avenue, ' + place + (ownEvidence ? ' 78702, United States' : ' L5B 1M1, Canada') + '.</p><a href="/team">Our team</a></body></html>',
    [origin + '/team']: '<html><body><p>Our local clinic has served the neighbourhood for many years. We welcome new patients and offer appointments for families throughout the week.</p><article><h2>' + dentist + '</h2><p>' + title + '</p><a href="mailto:' + address + '">' + address + '</a></article></body></html>',
  }
  assert.equal(await runJob(db, job, {
    master, discover: true, discoverImpl: async () => found, enrichImpl: null,
    fetchImpl: proofJudgeYes,
    crawlGet: async url => { crawlRequests.push(url); return { status: pages[url] ? 200 : 404, body: pages[url] ?? '', finalUrl: url } },
  }), 'done')
  const completion = db.prepare('SELECT enrich_started_at, enrich_finished_at FROM scan_jobs WHERE id = ?').get(id) as {
    enrich_started_at: number | null; enrich_finished_at: number | null
  }
  assert.ok(completion.enrich_started_at, 'Discovery starts post-finish contact enrichment')
  assert.ok(completion.enrich_finished_at, 'Discovery finishes post-finish contact enrichment')
  type SavedLead = Parameters<typeof discoverApprove>[0] & { id: string; date_status: string | null }
  const [saved] = listLeads(db, 'T', id, 50, false) as SavedLead[]
  assert.ok(saved)
  assert.equal(saved.date_status, 'verified')
  assert.equal(saved.event_date, '2026-11-20')
  assert.ok(db.prepare('SELECT 1 FROM crawl_pages WHERE scan_job_id = ? AND url = ?').get(id, origin + '/team'), crawlRequests.join(', '))
  assert.equal(saved.company_domain, 'ferndental.com')
  const contacts = enrichmentsForLeads(db, 'T', [saved.id])[saved.id] ?? []
  assert.ok(contacts.some(row => row.kind === 'person' && row.value === 'Dana Ruiz, ' + title && row.source_url === origin + '/team'))
  const contactLead = { ...saved, enrichments: contacts }
  const displayed = discoverContact(contactLead)
  assert.equal(displayed?.person?.name, 'Dana Ruiz')
  // Contact depth (product call 2026-12-14): the clinic's own published inbox (info@, office@) read on its own site is shown as its
  // contact when no named person's own address is published, said as a shared inbox; beside the named buyer it turns Approve on
  // (#2704, narrowing #2606). reception@ is not a contact route the crawl reads.
  const companyInbox = mailbox === 'info' || mailbox === 'office' || mailbox === 'geral' || mailbox === 'biuro'
  assert.equal(displayed?.email?.address ?? null, hasPersonalAddress || companyInbox ? address : null)
  assert.equal(displayed?.companyInbox ?? false, companyInbox)
  assert.deepEqual(contacts.filter(row => row.connector === 'discover' && row.kind === 'person').map(row => row.value), ['Dana Ruiz, ' + title])
  const adoptedEmail = contacts.find(row => row.connector === 'discover' && row.kind === 'email')
  assert.deepEqual(adoptedEmail && [adoptedEmail.label, adoptedEmail.source_url],
    // 3d617b0c: an address read beside the buyer on their own page is stored under the verified-on-source-page label
    // (discoverEmailLabel), the only label READY accepts since 4fb339bc; the approval check below still has to pass with it
    hasPersonalAddress ? [discoverEmailLabel(address, 'Dana Ruiz', title), origin + '/team'] : companyInbox ? [COMPANY_INBOX_LABEL, origin + '/team'] : undefined)
  assert.equal(discoverApprove(contactLead, new Date(Date.now())).ok, hasPersonalAddress || companyInbox)
})

test('#1726 and #1980: a saved work address gets routing evidence without lifting source review', async t => {
  const db = new Database(':memory:')
  try {
    const master = randomBytes(32)
    migrateAllSqlite(db)
    saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
    const id = createQueryJob(db, 'T', { query: 'Local clinics opening a second office' })
    const job = claimKeyedJob(db, id)
    assert.ok(job)
    const domain = 'northwind-dental.example'
    const source = `https://${domain}/team`
    const candidate = lead({ email: `dana.ruiz@${domain}`, email_source_url: source })
    t.mock.method(Resolver.prototype, 'resolveMx', async () => [{ exchange: 'aspmx.l.google.com', priority: 1 }])
    let providerCalls = 0
    assert.equal(await runJob(db, job, {
      master, discover: true, enrichImpl: null,
      fetchImpl: async (_input, init) => {
        if (String(init?.body).includes('claude-haiku-5-5')) providerCalls++
        return new Response(null, { status: 403 })
      },
      discoverImpl: async () => ({
        leads: [candidate],
        seen: [
          { url: candidate.evidence_url, title: candidate.company, page_age: null, text: candidate.evidence_quote! },
          { url: source, title: 'Northwind Dental team', page_age: null, text: `Dana Ruiz, Practice Owner. Email: ${candidate.email}.` },
        ],
        // the run's budget is 80% of its US$1.50 reserve, US$1.20, since 6e2beccc lifted the old US$1 ceiling: this leaves less
        // than one judgement's reserve
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 1.199 },
        stop: 'end_turn', model: 'claude-opus-5-5', note: null,
      }),
    }), 'done')
    assert.equal(providerCalls, 0)
    const row = db.prepare('SELECT review_reason, timing_note FROM leads WHERE scan_job_id = ?').get(id)
    assert.deepEqual(row, { review_reason: 'source_review_required', timing_note: 'Proof not checked (spend cap).' })
    assert.deepEqual(db.prepare(`SELECT e.value, e.source_url FROM lead_enrichments e JOIN leads l ON l.id = e.lead_id
      WHERE e.tenant_id = 'T' AND l.scan_job_id = ? AND e.kind = 'deliverability'`).all(id),
    [{ value: `@${domain}|mx_found`, source_url: source }])
  } finally {
    db.close()
  }
})

test('DATES review: the full cited page can prove a dated signal missing from the reader excerpt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-15T12:00:00Z') })
  const master = randomBytes(32)
  process.env.DAZL_MASTER_KEY = master.toString('base64')
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'Dental clinics opening a new location', seller: 'Clinic fit-out contractor' })
  const job = claimKeyedJob(db, id)
  assert.ok(job)

  t.mock.method(Resolver.prototype, 'resolve4', async () => ['93.184.216.34'])
  t.mock.method(Resolver.prototype, 'resolve6', async () => [])
  const source = 'https://news.example/northwind'
  const unsupported = 'https://news.example/westfield'
  const pageDate = '14 October 2026'
  const canned: DiscoverResult = {
    leads: [
      lead({ evidence_url: source, email: 'dana.ruiz@northwind-dental.example', email_source_url: 'https://northwind-dental.example/team' }),
      lead({ company: 'Westfield Dental', domain: 'westfield-dental.example', evidence_url: unsupported, evidence_quote: 'Westfield Dental will open its second clinic', email: 'dana.ruiz@westfield-dental.example', email_source_url: 'https://westfield-dental.example/team' }),
    ],
    seen: [
      { url: 'https://northwind-dental.example/team', title: 'Team', page_age: null, text: 'Dana Ruiz, Practice Owner, Northwind Dental. dana.ruiz@northwind-dental.example' },
      { url: source, title: 'Northwind Dental', page_age: null, text: `Northwind Dental news. Published ${pageDate}.` },
      { url: unsupported, title: 'Westfield Dental', page_age: null, text: `Westfield Dental news. Published ${pageDate}.` },
    ],
    usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0, searches: 2, requests: 1, usd: 0.04 },
    stop: 'end_turn', model: 'claude-opus-5-5', note: null,
  }
  let first = true
  const fetchImpl: typeof fetch = async url => {
    if (String(url) === source) return new Response(`<p>On ${pageDate}, Northwind Dental will open its second clinic downtown.</p>`, { headers: { "content-type": "text/html" } })
    if (String(url) === unsupported) return new Response(`<p>Published ${pageDate}. Westfield Dental has updated its privacy notice.</p>`, { headers: { "content-type": "text/html" } })
    return proofJudgeYes(url)
  }
  assert.equal(await runJob(db, job, { master, fetchImpl, discover: true, enrichImpl: null, discoverImpl: async () => {
    if (!first) return { ...canned, leads: [], seen: [] }
    first = false
    return canned
  } }), 'done')

  const rows = listLeads(db, 'T', id, 50, false) as (Record<string, unknown> & { id: string; company: string })[]
  const proved = rows.find(row => row.company === 'Northwind Dental')!
  const held = rows.find(row => row.company === 'Westfield Dental')!
  // Hold the mailbox check constant so the cited signal, not the address, decides this comparison.
  addEnrichment(db, 'T', proved.id, acceptedMailbox('dana.ruiz@northwind-dental.example'))
  addEnrichment(db, 'T', held.id, acceptedMailbox('dana.ruiz@westfield-dental.example'))
  const stored = enrichmentsForLeads(db, 'T', rows.map(row => row.id))
  assert.equal(proved.review_reason, null, 'a source that names the company, proves the signal and prints the date clears review')
  assert.equal(proved.event_date, '2026-10-14')
  assert.equal(proved.event_date_proof, 'page_bound')
  assert.equal(leadHoldReason(db, 'T', proved, stored[proved.id] ?? [], { windowDays: null, timingRequired: false }, new Date()), null)
  assert.equal(held.review_reason, 'quote_unconfirmed')
  assert.deepEqual(discoverApprove({ ...held, review_reason: 'quote_unconfirmed' }), {
    ok: false, reason: 'The proof page does not confirm the claimed signal. Find a dated source that confirms it.',
  })
  assert.equal(held.event_date_proof, null, 'a page date does not prove an unsupported signal')
  assert.equal(leadHoldReason(db, 'T', held, stored[held.id] ?? [], { windowDays: null, timingRequired: false }, new Date()), 'the proof page does not confirm the claimed signal')
})

test('DATES review: a missing quote never bypasses an inaccessible page or a refused proof check', async t => {
  t.mock.method(Resolver.prototype, 'resolve4', async () => ['93.184.216.34'])
  t.mock.method(Resolver.prototype, 'resolve6', async () => [])
  const item = lead({ person: null, title: null, person_source_url: null })
  const seen = (text: string) => [{ url: item.evidence_url, title: item.company, page_age: null, text }]
  const excerpt = seen('Northwind Dental news. Published 14 October 2026.')
  const now = new Date('2026-10-15T12:00:00Z')
  let reads = 0
  const denied: typeof fetch = async () => { reads++; return new Response(null, { status: 403 }) }
  const held = await checkLead(item, excerpt, denied, 500, now)
  assert.equal(held.signal_seen, false)
  assert.equal(held.proof_read_by, 'reader')
  assert.equal(reads, 1)
  const gone = await checkLead(item, excerpt, async () => new Response(null, { status: 410 }), 500, now)
  assert.equal(gone.proof, 'gone')
  const full = seen('On 14 October 2026 Northwind Dental will open its second clinic downtown.')
  const refused = await checkLead(item, full, denied, 500, now, async () => 'spend_cap' as const)
  assert.equal(refused.proof_check, 'spend_cap')
  assert.equal(refused.signal_seen, false)
  assert.equal(reads, 1, 'no retry after refusal')
  const undated = await checkLead(item, seen('Northwind Dental news.'), async () => new Response(full[0].text), 500, now)
  assert.equal(undated.signal_seen, false, 'a metadata lookup alone cannot confirm the signal')
})

test('DATES private destinations and redirects cannot supply a missing quote in streamed results', async t => {
  const item = lead({})
  const excerpt = [{ url: item.evidence_url, title: item.company, page_age: null, text: 'Northwind Dental news. Published 14 October 2026.' }]
  const now = new Date('2026-10-15T12:00:00Z')
  let addresses = ['93.184.216.34', '10.0.0.1']
  t.mock.method(Resolver.prototype, 'resolve4', async () => addresses)
  t.mock.method(Resolver.prototype, 'resolve6', async () => [])
  const redirects: string[] = []
  const read: typeof fetch = async (_, init) => {
    redirects.push(String(init?.redirect))
    return Response.redirect('https://other.example/')
  }
  await checkLead(item, excerpt, read, 500, now)
  assert.deepEqual(redirects, [])
  addresses = ['93.184.216.34']
  const held = await checkLead(item, excerpt, read, 500, now)
  assert.deepEqual(redirects, ['manual'])
  assert.equal(held.signal_seen, false)
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', randomBytes(32))
  const id = createQueryJob(db, 'T', { query: 'Dental clinics opening a new location', seller: 'Clinic fit-out contractor' })
  const job = claimKeyedJob(db, id)
  assert.ok(job)
  streamDiscoveryLeadProgress(db, job, { ...held, contact_research: { reason: 'no_match', pages_read: 1, team_pages_read: 0, linkedin_match: false } })
  assert.deepEqual(db.prepare('SELECT review_reason, event_date_proof, event_date_proof_note FROM leads WHERE scan_job_id=?').get(id),
    { review_reason: 'quote_unconfirmed', event_date_proof: null, event_date_proof_note: null })
})

test('DATES a publication day alone is insufficient for a venue opening', async t => {
  // Anonymized from the Taste of Manchester opening report, 20 August 2026.
  t.mock.method(Resolver.prototype, 'resolve4', async () => ['93.184.216.34'])
  t.mock.method(Resolver.prototype, 'resolve6', async () => [])
  const item = lead({ company: 'Example Gyros', domain: 'example-gyros.example', signal: 'New venue opening',
    signal_date: '2026-08-20', evidence_url: 'https://news.example/venue', person: null, title: null, person_source_url: null,
    evidence_quote: 'Example Gyros, will open its doors in the Food Court' })
  const excerpt = 'Example Gyros to give away 100 free gyros next week. 20 August 2026.'
  const seen = [{ url: item.evidence_url, title: item.company, page_age: null, text: excerpt }]
  const read = (more: string) => checkLead(item, seen, async () => new Response('<p>' + excerpt + more + '</p>',
    { headers: { 'content-type': 'text/html' } }), 500, new Date('2026-08-21T00:00:00Z'))
  assert.equal((await read('')).signal_seen, false)
  assert.equal((await read(' Independent street food spot, Example Gyros, will open its doors in the Food Court on Monday 24th August.')).quote_on_page, true)
})

for (const mode of ['no crawl', 'website crawl', 'write failure']) test(`#1910 #2251 A first search cannot appear complete before its contacts commit (${mode})`, async t => {
  const crawl = mode === 'website crawl'
  const previous = process.env.SITECRAWL_ENABLED
  process.env.SITECRAWL_ENABLED = crawl ? '1' : '0'
  const dir = mkdtempSync(join(tmpdir(), 'dazl-first-search-'))
  const file = join(dir, 'results.sqlite')
  const db = new Database(file)
  db.pragma('journal_mode = WAL')
  const reader = new Database(file, { readonly: true })
  t.after(async () => {
    await flushModelOutcomes()
    reader.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
    if (previous === undefined) delete process.env.SITECRAWL_ENABLED
    else process.env.SITECRAWL_ENABLED = previous
  })
  migrateAllSqlite(db)
  const master = randomBytes(32)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'dentists in Oakville' })
  const job = claimKeyedJob(db, id)
  assert.ok(job)

  // Sample the committed status from another connection, as a browser poll
  // served by a separate web process would see it while the worker writes.
  const poll = reader.prepare('SELECT status, enrich_started_at, enrich_finished_at FROM scan_jobs WHERE id = ? AND user_id = ?')
  const status = () => effectiveStatus(poll.get(id, 'T') as EnrichFields)
  const writing: string[] = [], fetching: string[] = [], faults: string[] = []
  const restore = setScanFailureReporter(event => { faults.push(event.code) })
  t.after(restore)
  db.function('sample_status', () => {
    writing.push(status())
    if (mode === 'write failure') throw new Error('contact store unavailable')
    return 0
  })
  db.exec(`CREATE TEMP TRIGGER contact_write BEFORE INSERT ON lead_enrichments
    WHEN NEW.connector = 'discover' AND NEW.kind = 'person'
    BEGIN SELECT sample_status(); END`)

  const item = lead({ evidence_url: 'https://northwind-dental.example/team' })
  const page = 'On 14 October 2026 Northwind Dental will open its second clinic in Oakville. Dana Ruiz, Practice Owner.'
  let runs = 0
  assert.equal(await runJob(db, job, {
    master, discover: true, enrichImpl: null, fetchImpl: proofJudgeYes,
    discoverImpl: async () => ({
      leads: runs++ ? [] : [item],
      seen: [{ url: item.evidence_url, title: item.company, page_age: null, text: page }],
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 },
      stop: 'end_turn', model: 'claude-opus-5-5', note: null,
    }),
    crawlGet: async url => {
      fetching.push(status())
      return { status: 200, body: url.endsWith('/robots.txt') ? 'User-agent: *\nDisallow: /' : page, finalUrl: url }
    },
  }), mode === 'write failure' ? 'failed' : 'done')
  assert.deepEqual(writing, ['running'])
  if (mode === 'write failure') {
    assert.deepEqual(faults, ['discovery_save_failed'])
    assert.equal(status(), 'failed', 'a settled search must not be queued and charged a second time')
    assert.equal(reader.prepare('SELECT count(*) FROM leads WHERE scan_job_id = ?').pluck().get(id), 1, 'keep the checked company')
    return
  }
  assert.deepEqual(faults, [])
  assert.deepEqual([...new Set(fetching)], crawl ? ['enriching'] : [])
  assert.equal(status(), 'done')
  const [saved] = reader.prepare('SELECT id FROM leads WHERE scan_job_id = ?').all(id) as { id: string }[]
  const rows = enrichmentsForLeads(reader, 'T', [saved.id])[saved.id]
  assert.ok(rows.some(row => row.connector === 'discover' && row.kind === 'person' && row.value === 'Dana Ruiz, Practice Owner'))
})

for (const rejection of ['leads', 'scan_source_runs', 'all reports'] as const) test(`#1910 #2124 repeated write failures never requeue a settled search or erase streamed contacts (${rejection})`, async t => {
  const db = new Database(':memory:')
  t.after(async () => { await flushModelOutcomes(); db.close() })
  migrateAllSqlite(db)
  const master = randomBytes(32)
  saveKey(db, 'T', 'anthropic', 'sk-ant-test', master)
  const id = createQueryJob(db, 'T', { query: 'dentists in Oakville', icp: JSON.stringify({ summary: 'dentists in Oakville', who: ['dentists'], where: ['Oakville'] }) })
  const job = claimKeyedJob(db, id)
  assert.ok(job)
  const item = lead({ evidence_url: 'https://northwind-dental.example/team' })
  const seen = [{ url: item.evidence_url, title: item.company, page_age: null, text: 'On 14 October 2026 Northwind Dental will open its second clinic in Oakville. Dana Ruiz, Practice Owner.' }]
  const checked = await checkLead(item, seen, proofJudgeYes, 500, new Date('2026-10-15'), async () => true)
  const streamed = streamDiscoveryLeadProgress(db, job, checked)
  assert.ok(streamed)
  const faults: string[] = []
  t.after(setScanFailureReporter(event => { faults.push(event.code) }))
  // Reject both the initial publication and its fallback, leaving scan_jobs
  // writable. Even a broken usage report must not let the reaper retry.
  const blocked = rejection === 'all reports' ? ['scan_source_runs', 'scan_run_report', 'scan_model_calls'] : [rejection]
  for (const table of blocked) db.exec(`CREATE TEMP TRIGGER reject_${table} BEFORE INSERT ON ${table}
    BEGIN SELECT RAISE(ABORT, 'publication unavailable'); END`)
  let runs = 0
  const result = await runJob(db, job, {
    master, discover: true, enrichImpl: null,
    fetchImpl: async (input, init) => String(init?.body).includes('saved targeting fields')
      ? Response.json({ model: 'claude-sonnet-4-5', usage: { input_tokens: 100, output_tokens: 30 }, content: [{ type: 'text', text: '{"decision":"keep"}' }] })
      : proofJudgeYes(input, init),
    discoverImpl: async () => ({
      leads: runs++ ? [] : [item], seen,
      usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 },
      stop: 'end_turn', model: 'claude-opus-5-5', note: null,
    }),
  })
  assert.equal(result, 'failed')
  assert.deepEqual(faults, ['discovery_save_failed'])
  assert.deepEqual(db.prepare('SELECT status, error FROM scan_jobs WHERE id = ?').get(id),
    { status: 'failed', error: 'discovery_save_failed' })
  db.prepare("UPDATE scan_jobs SET claimed_at = 0 WHERE id = ? AND status = 'running'").run(id)
  reapStaleRunningJobs(db)
  assert.equal(claimKeyedJob(db, id), null)
  assert.deepEqual(db.prepare('SELECT kind, status FROM scan_spend_calls WHERE scan_job_id = ? ORDER BY rowid').all(id),
    [{ kind: 'llm.anthropic', status: 'settled' }, { kind: 'llm.anthropic.web_search', status: 'settled' }])
  assert.deepEqual(db.prepare('SELECT input_tokens, output_tokens FROM scan_model_calls WHERE job_id = ?').all(id),
    rejection === 'all reports' ? [] : [{ input_tokens: 100, output_tokens: 30 }])
  assert.deepEqual(db.prepare('SELECT id FROM leads WHERE scan_job_id = ?').all(id), [{ id: streamed }])
  assert.ok(enrichmentsForLeads(db, 'T', [streamed])[streamed].some(row => row.kind === 'person' && row.value === 'Dana Ruiz, Practice Owner'))
})

test('#1043 a saved competitor is withheld from its own workspace only, and an unreadable list stops the hold from guessing', async t => {
  const item = lead({})
  const excerpt = [{ url: item.evidence_url, title: item.company, page_age: null, text: 'Northwind Dental news. Published 14 October 2026.' }]
  t.mock.method(Resolver.prototype, 'resolve4', async () => ['93.184.216.34'])
  t.mock.method(Resolver.prototype, 'resolve6', async () => [])
  const checked = await checkLead(item, excerpt, async () => Response.redirect('https://other.example/'), 500, new Date('2026-10-15T12:00:00Z'))
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const stream = (tenant: string) => {
    saveKey(db, tenant, 'anthropic', 'sk-ant-test', randomBytes(32))
    const id = createQueryJob(db, tenant, { query: 'Dental clinics opening a new location', seller: 'Clinic fit-out contractor' })
    const job = claimKeyedJob(db, id)
    assert.ok(job)
    streamDiscoveryLeadProgress(db, job, { ...checked, contact_research: { reason: 'no_match', pages_read: 1, team_pages_read: 0, linkedin_match: false } })
    return (db.prepare('SELECT COUNT(*) AS n FROM leads WHERE scan_job_id=?').get(id) as { n: number }).n
  }
  db.prepare('INSERT INTO tenant_competitors (tenant_id, name, position) VALUES (?, ?, 0)').run('A', item.company)
  assert.equal(stream('B'), 1, 'another workspace keeps the company')
  assert.equal(stream('A'), 0, 'the workspace that saved it as a competitor does not')
  db.exec('ALTER TABLE tenant_competitors RENAME COLUMN name TO broken')
  assert.throws(() => stream('B'), /no such column/, 'a list that cannot be read is not an empty list')
})
