// Refs #754, #1043, #1042 and #757. Uses the real play wording from #1720
// with invented firms and contacts. The network fence remains active.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test, { type TestContext } from 'node:test'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import type { DiscoverResult } from '../lib/discover/agent.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import { saveKey } from '../lib/llm/key-store.ts'
import { saveMemory } from '../lib/memory.ts'
import { rejectLead, releaseLead, type RejectReason } from '../lib/scan/feedback.ts'
import { accountKeys, keyHash } from '../lib/scan/lookalike-discovery.ts'
import { claimKeyedJob, runJob, streamDiscoveryLeadProgress, withdrawDiscoveryLead } from '../lib/scan/runner.ts'
import { createQueryJob, listLeads } from '../lib/scan/store.ts'
import { enrichmentsForLeads } from '../lib/connectors/store.ts'
import { isUnconfirmedTimingResearch } from '../lib/lead-state.ts'
import { FAULT_SCAN_ENDINGS } from '../lib/scan/failure-report.ts'
import { outcomeOwnCopy, scanOutcome } from '../lib/scan/scan-outcome.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const query = 'Toronto marketing agencies hiring SDRs'
const tenant = 'seller'
const customer = 'Ridge Studio'
const companySite = 'ridge-studio.example'
const quote = customer + ' is hiring SDRs in Toronto'
const base: CheckedLead = {
  company: customer, domain: companySite, person: 'Taylor Jones', title: 'Sales Director', confidence: 'high',
  email: 'taylor@ridge-studio.example', email_source_url: 'https://ridge-studio.example/team',
  linkedin_url: 'https://www.linkedin.com/in/example-buyer', person_source_url: 'https://ridge-studio.example/team',
  signal: quote, signal_date: '2026-11-19', why: quote, evidence_url: 'https://jobs.example/opening',
  evidence_quote: quote, proof: 'confirmed', proof_read_by: 'dazl', signal_seen: true, quote_on_page: true,
  claim_lacks: [], page_age: null, date: '2026-11-19', date_source: 'page', date_on_page: true,
}
const bare: CheckedLead = { ...base, person: null, title: null, person_source_url: null, email: null, email_source_url: null, linkedin_url: null }

function setup(t: TestContext, withPrior = true) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const master = randomBytes(32)
  saveKey(db, tenant, 'anthropic', 'sk-ant-fixture', master)
  const start = (watchId?: string, icp?: string) => {
    const id = createQueryJob(db, tenant, { query, watchId, icp, seller: 'Sales training' })
    const job = claimKeyedJob(db, id)
    assert.ok(job)
    return job
  }
  if (withPrior) {
    const prior = createQueryJob(db, tenant, { query: 'Growing studios' })
    assert.ok(claimKeyedJob(db, prior))
    db.prepare("INSERT INTO leads (id,scan_job_id,company,company_domain,name,contact,signal,source_url,event_date,confidence) VALUES('prior',?,?,?,?,?,?,?,?,80)")
      .run(prior, customer, companySite, base.person, base.email, quote, base.evidence_url, base.date)
    db.prepare("UPDATE scan_jobs SET status='done' WHERE id=?").run(prior)
  }
  const reject = async (reason: RejectReason, person?: string) =>
    assert.equal((await rejectLead(sqliteDb(db), tenant, 'prior', { reason, person })).status, 'rejected')
  const rows = (id: string) => db.prepare('SELECT company, company_domain, name, watch_new FROM leads WHERE scan_job_id=? ORDER BY company_domain').all(id)
  const run = async (job: ReturnType<typeof start>, leads: CheckedLead[], crawlGet?: NonNullable<Parameters<typeof runJob>[2]>['crawlGet']) => {
    let pass = 0
    const result: DiscoverResult = {
      leads, seen: leads.map(l => ({ url: l.evidence_url, page_age: null, title: l.company, text: 'On November 19, 2026 ' + l.evidence_quote })),
      usage: { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_write_tokens: 0, searches: 1, requests: 1, usd: 0.01 },
      stop: 'end_turn', model: 'claude-opus-5-5', note: null,
    }
    return runJob(db, job, {
      master, discover: true, enrichImpl: null, crawlGet,
      discoverImpl: async () => pass++ === 0 ? result : { ...result, leads: [], seen: [] },
      fetchImpl: async input => String(input) === 'https://api.anthropic.com/v1/messages'
        ? Response.json({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'YES' }], usage: { input_tokens: 0, output_tokens: 0 } })
        : new Response(null, { status: 403 }),
    })
  }
  return { db, start, reject, rows, run, master }
}

test('an account rejection survives a different play and company alias, including review rows, until undo', async t => {
  const { db, start, reject, rows, run } = setup(t)
  await reject('existing_relationship')
  const job = start()
  const alias = { ...bare, company: 'Ridge Agency', evidence_url: 'https://other.example/job' }
  streamDiscoveryLeadProgress(db, job, alias)
  streamDiscoveryLeadProgress(db, job, { ...base, signal_seen: false, contact_research: { reason: 'no_match', pages_read: 1, team_pages_read: 0, linkedin_match: false } })
  assert.deepEqual(rows(job.id), [])
  assert.equal(await run(job, [bare, alias]), 'done')
  assert.deepEqual(rows(job.id), [])
  const drops = db.prepare('SELECT drop_reasons FROM scan_jobs WHERE id=?').pluck().get(job.id) as string
  assert.equal(JSON.parse(drops).previously_rejected, 2)
  await releaseLead(sqliteDb(db), tenant, 'prior')
  const next = start()
  assert.equal(await run(next, [bare]), 'done')
  assert.equal(rows(next.id).length, 1)
})

test('Memory blocks by name, by website subdomain and by contact domain before any result is visible', async t => {
  const { db, start, rows, run } = setup(t)
  saveMemory(db, 'other', { exclusions: [customer] })
  saveMemory(db, tenant, { exclusions: ['out.example', 'Excluded Account'] })
  const job = start()
  streamDiscoveryLeadProgress(db, job, { ...base, domain: null, email: 'team@mail.out.example' })
  streamDiscoveryLeadProgress(db, job, { ...bare, domain: null, company: 'Excluded Account Inc' })
  assert.deepEqual(rows(job.id), [])
  assert.equal(await run(job, [{ ...bare, domain: 'team.out.example' }]), 'done')
  assert.deepEqual(rows(job.id), [])
  const next = start()
  streamDiscoveryLeadProgress(db, next, bare)
  assert.equal(rows(next.id).length, 1)
})

test('wrong timing holds a mirror, an undated claim and a newer index date, but allows a later event', async t => {
  const { db, start, reject, rows } = setup(t)
  await reject('wrong_timing')
  const job = start()
  const mirror = { ...base, evidence_url: 'https://jobs.example/mirror' }
  streamDiscoveryLeadProgress(db, job, mirror)
  streamDiscoveryLeadProgress(db, job, { ...mirror, date: null })
  streamDiscoveryLeadProgress(db, job, { ...mirror, date: '2026-11-21', date_source: 'index', date_on_page: false })
  assert.deepEqual(rows(job.id), [])
  streamDiscoveryLeadProgress(db, job, { ...mirror, date: '2026-11-21' })
  assert.equal(rows(job.id).length, 1)
})

test('wrong person strips the person and all their routes from both writers, keeping company evidence', async t => {
  const { db, start, rows, run, reject } = setup(t)
  await reject('wrong_person')
  const job = start()
  streamDiscoveryLeadProgress(db, job, { ...base, likely_email: base.email, request_reply: 'Reply to Taylor' })
  const check = () => {
    assert.deepEqual(rows(job.id), [{ company: customer, company_domain: companySite, name: '', watch_new: 0 }])
    assert.equal(db.prepare("SELECT COUNT(*) FROM lead_enrichments WHERE tenant_id=? AND kind IN ('email','person','linkedin','likely_email','request_reply')").pluck().get(tenant), 0)
  }
  check()
  assert.equal(await run(job, [base]), 'done')
  check()
  const next = start()
  streamDiscoveryLeadProgress(db, next, { ...bare, person: 'Riley Chen' })
  assert.equal(db.prepare('SELECT name FROM leads WHERE scan_job_id=?').pluck().get(next.id), 'Riley Chen')
})

test('#2249 both discovery writers keep a legacy suggestion separate from verified email', async t => {
  const { db, start, run } = setup(t, false)
  const source = `https://${companySite}/team`
  const candidate = { ...base, email: null, email_source_url: null, likely_email: base.email, likely_email_source_url: source }
  for (const phase of ['stream', 'finish']) {
    const job = start()
    if (phase === 'stream') streamDiscoveryLeadProgress(db, job, candidate)
    else assert.equal(await run(job, [candidate]), 'done')
    const row = db.prepare('SELECT id, contact FROM leads WHERE scan_job_id=?').get(job.id) as { id: string; contact: string | null } | undefined
    assert.ok(row, phase)
    assert.equal(row.contact, null, phase)
    const contacts = enrichmentsForLeads(db, tenant, [row.id])[row.id]?.filter(e => e.kind === 'email' || e.kind === 'likely_email')
    assert.deepEqual(contacts?.map(e => ({ kind: e.kind, value: e.value, source: e.source_url })),
      [{ kind: 'likely_email', value: base.email, source }], phase)
  }
})

test('a malformed feedback store stops the search before dispatch, never waives holds', async t => {
  const { db, start, rows, master } = setup(t)
  const job = start()
  db.exec('ALTER TABLE lead_feedback RENAME COLUMN version TO broken_version')
  let calls = 0
  assert.equal(await runJob(db, job, { master, discover: true, discoverImpl: async () => { calls++; throw new Error('unexpected call') } }), 'failed')
  assert.equal(calls, 0)
  assert.deepEqual(rows(job.id), [])
  const error = db.prepare('SELECT error FROM scan_jobs WHERE id=?').pluck().get(job.id) as string
  assert.equal(error, 'feedback_unreadable')
  assert.ok(FAULT_SCAN_ENDINGS.has(error))
  const result = scanOutcome({ id: job.id, status: 'failed', error })
  assert.match(outcomeOwnCopy(result) ?? '', /saved exclusions.*Try again/)
  assert.doesNotMatch(outcomeOwnCopy(result) ?? '', /feedback_unreadable/)
  assert.equal(result.next?.rerun, true)
})

test('a lookalike search excludes supplied accounts by the checked domain on third-party evidence', async t => {
  const { db, start, rows } = setup(t)
  const keys = accountKeys({ name: 'Old Legal Name', domain: companySite }).map(keyHash).join('')
  const job = start(undefined, JSON.stringify({ summary: query, lookalike: {
    v: 1, p: 5, q: 5, f: [], exclusionsOnly: true, h: { p: 1, b: 0.5, n: 4 }, k: { c: keys, x: '', n: '' },
  } }))
  streamDiscoveryLeadProgress(db, job, base)
  assert.deepEqual(rows(job.id), [])
  streamDiscoveryLeadProgress(db, job, { ...base, domain: 'unrelated.example' })
  assert.equal(rows(job.id).length, 1)
})

test('a watch marks only new leads when the run finishes, never while streaming', async t => {
  const { db, start, rows, run } = setup(t)
  db.prepare("INSERT INTO watches(id,user_id,query,icp,next_run_at) VALUES('repeat', ?, ?, '{}', 1)").run(tenant, query)
  const first = start('repeat')
  streamDiscoveryLeadProgress(db, first, bare)
  assert.equal(db.prepare('SELECT count(*) FROM watch_seen').pluck().get(), 0)
  assert.equal(await run(first, [bare]), 'done')
  assert.deepEqual(rows(first.id), [{ company: customer, company_domain: companySite, name: '', watch_new: 1 }])
  assert.equal(db.prepare('SELECT count(*) FROM watch_seen').pluck().get(), 1)
  const second = start('repeat')
  assert.equal(await run(second, [bare]), 'done')
  assert.deepEqual(rows(second.id), [{ company: customer, company_domain: companySite, name: '', watch_new: 0 }])
})

test('same-name businesses get independent sites, contacts and withdrawals across progress updates', t => {
  const { db, start, rows } = setup(t)
  const job = start()
  streamDiscoveryLeadProgress(db, job, { ...bare, domain: null })
  streamDiscoveryLeadProgress(db, job, base)
  const other = { ...bare, domain: 'harbour.example', evidence_url: 'https://jobs.example/harbour' }
  streamDiscoveryLeadProgress(db, job, other)
  assert.deepEqual(rows(job.id), [
    { company: customer, company_domain: other.domain, name: '', watch_new: 0 },
    { company: customer, company_domain: companySite, name: base.person, watch_new: 0 },
  ])
  withdrawDiscoveryLead(db, job, other)
  assert.deepEqual(rows(job.id), [{ company: customer, company_domain: companySite, name: base.person, watch_new: 0 }])
})

test('a new account can search without any saved rules, including the first result', async t => {
  const { db, start, rows, run } = setup(t, false)
  for (const table of ['scan_jobs', 'lead_feedback', 'tenant_memory']) {
    assert.equal(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), 0)
  }
  const first = start()
  assert.equal(await run(first, [bare]), 'done')
  assert.equal(rows(first.id).length, 1)
})

test('an unreadable exclusions list cannot silently turn into no exclusions', async t => {
  const { db, start, rows, run } = setup(t)
  saveMemory(db, tenant, { exclusions: [companySite] })
  db.prepare("UPDATE tenant_memory SET exclusions='broken' WHERE tenant_id=?").run(tenant)
  const job = start()
  assert.equal(await run(job, [bare]), 'failed')
  assert.deepEqual(rows(job.id), [])
})

test('a rejected buyer is not reintroduced by the real post-search website pass, while a different buyer can be saved', async t => {
  const { db, start, reject, run } = setup(t)
  await reject('wrong_person')
  const setting = process.env.SITECRAWL_ENABLED
  process.env.SITECRAWL_ENABLED = '1'
  t.after(() => { if (setting === undefined) delete process.env.SITECRAWL_ENABLED; else process.env.SITECRAWL_ENABLED = setting })
  const home = 'https://ridgestudio.com'
  const evidence = home + '/careers'
  // The prior rejection must name the same company's domain, just as it does on a repeated scan.
  db.prepare("UPDATE lead_feedback SET domain='ridgestudio.com' WHERE tenant_id=?").run(tenant)
  for (const person of ['Taylor Jones', 'Riley Chen']) {
    const job = start()
    db.prepare('UPDATE scan_jobs SET icp = ?, icp_inferred = 1 WHERE id=?').run(JSON.stringify({ who: ['Sales Director'], where: ['Toronto, ON'] }), job.id)
    const email = person.toLowerCase().replace(' ', '.') + '@ridgestudio.com'
    const pages: Record<string, string> = {
      [evidence]: '<html><body>' + quote + ' <a href="' + home + '/">Ridge Studio</a></body></html>',
      [home + '/robots.txt']: 'User-agent: *\nAllow: /',
      [home + '/']: '<html><body><h1>Ridge Studio</h1><p>100 Example Avenue, Toronto, ON M5B 1M1, Canada.</p><a href="/team">Our team</a></body></html>',
      [home + '/team']: '<html><body><p>Our local agency has served the neighbourhood for many years. We work with the local community and regional businesses.</p><article><h2>' + person + '</h2><p>Sales Director</p><a href="mailto:' + email + '">' + email + '</a></article></body></html>',
    }
    const seen: string[] = []
    assert.equal(await run(job, [{ ...bare, domain: 'ridgestudio.com', evidence_url: evidence }], async url => {
      seen.push(url)
      return { status: pages[url] ? 200 : 404, body: pages[url] ?? '', finalUrl: url }
    }), 'done')
    assert.ok(seen.includes(home + '/team'), seen.join(', '))
    const names = db.prepare("SELECT value FROM lead_enrichments WHERE kind='person' AND lead_id IN (SELECT id FROM leads WHERE scan_job_id=?)").pluck().all(job.id)
    if (person === 'Taylor Jones') {
      assert.deepEqual(names, [])
      assert.equal(db.prepare("SELECT count(*) FROM lead_enrichments WHERE kind='email' AND lead_id IN (SELECT id FROM leads WHERE scan_job_id=?)").pluck().get(job.id), 0)
    } else {
      assert.ok(names.includes('Riley Chen, Sales Director'))
    }
  }
})

test('a single directory page can cite two companies of the same name without crossing their records', t => {
  const { db, start, rows } = setup(t)
  const job = start()
  const second = { ...bare, domain: 'unrelated.example' }
  streamDiscoveryLeadProgress(db, job, bare)
  streamDiscoveryLeadProgress(db, job, second)
  assert.equal(rows(job.id).length, 2)
  withdrawDiscoveryLead(db, job, second)
  assert.deepEqual(rows(job.id), [{ company: customer, company_domain: companySite, name: '', watch_new: 0 }])
})

test('#757 a completed search enforces supplied aliases and retains the exclusion list for retries', async t => {
  const { db, start, rows, run } = setup(t)
  const keys = accountKeys({ name: 'Old Legal Name', domain: companySite }).map(keyHash).join('')
  const job = start(undefined, JSON.stringify({ summary: query, lookalike: {
    v: 1, p: 5, q: 5, f: [], exclusionsOnly: true, h: { p: 1, b: 0.5, n: 4 }, k: { c: keys, x: '', n: '' },
  } }))
  const alias = { ...base, company: 'Ridge Agency', domain: null, email: 'taylor@team.ridge-studio.example',
    evidence_quote: 'Ridge Agency is hiring SDRs in Toronto. Taylor Jones, taylor@team.ridge-studio.example',
    evidence_url: 'https://recruiting.example/ridge-agency', email_source_url: 'https://recruiting.example/ridge-agency' }
  streamDiscoveryLeadProgress(db, job, alias)
  assert.deepEqual(rows(job.id), [])
  assert.equal(await run(job, [bare, alias]), 'done')
  assert.deepEqual(rows(job.id), [])
  const drops = db.prepare('SELECT drop_reasons FROM scan_jobs WHERE id=?').pluck().get(job.id) as string
  assert.equal(JSON.parse(drops).lookalike_supplied_customer, 2)
  const saved = JSON.parse(db.prepare('SELECT icp FROM scan_jobs WHERE id=?').pluck().get(job.id) as string)
  assert.equal(saved.lookalike?.k.c, keys)
  assert.equal(saved.lookalike.exclusionsOnly, true)
})

test('a checked profile match appears in Leads before the search ends, without inventing an event date', t => {
  const { db, start } = setup(t, false)
  const job = start()
  const lead: CheckedLead = { ...bare, date: null, date_source: null, date_on_page: false, signal_date: null,
    qualification: { verdict: 'MATCH', score: 93, quote, url: bare.evidence_url, sells: null, sells_to: null } }
  const id = streamDiscoveryLeadProgress(db, job, lead)
  assert.ok(id)
  const snapshot = () => {
    const row = listLeads(db, tenant, job.id)[0] as { source_kind: string; event_date: string | null; review_reason: string | null }
    const enrichments = enrichmentsForLeads(db, tenant, [id])[id] ?? []
    return { ...row, enrichments }
  }
  assert.equal(isUnconfirmedTimingResearch(snapshot()), true, 'a preliminary page is insufficient')
  const checked: CheckedLead = { ...lead, contact_research: { reason: 'no_verified_buying_role_person', pages_read: 2, team_pages_read: 1, linkedin_match: false } }
  for (let i = 0; i < 2; i++) assert.equal(streamDiscoveryLeadProgress(db, job, checked), id)
  assert.equal(db.prepare('SELECT status FROM scan_jobs WHERE id=?').pluck().get(job.id), 'running')
  const current = snapshot()
  assert.equal(current.event_date, null)
  assert.equal(isUnconfirmedTimingResearch(current), false)
  assert.equal(isUnconfirmedTimingResearch({ ...current, window_held: true }), true, 'explicit timing still applies')
  assert.deepEqual(current.enrichments.filter(r => r.kind === 'qualification').map(r => [r.value, r.source_url]),
    [['MATCH 93/100: ' + quote, bare.evidence_url]])
  assert.deepEqual(enrichmentsForLeads(db, 'different-tenant', [id]), {})
  streamDiscoveryLeadProgress(db, job, { ...checked, qualification: undefined })
  assert.equal(isUnconfirmedTimingResearch(snapshot()), true, 'updated proof cannot keep a stale match')
  streamDiscoveryLeadProgress(db, job, { ...checked, unconfirmed_conditions: ['unverified condition'] })
  assert.equal(isUnconfirmedTimingResearch(snapshot()), true)
  db.prepare("UPDATE leads SET quarantined_at=1 WHERE id=?").run(id)
  streamDiscoveryLeadProgress(db, job, checked)
  assert.equal(snapshot().enrichments.some(r => r.kind === 'qualification'), false)
})
