// Owner decision 2026-12-25: Clay looks up the work email of a named buyer whose address no page prints. Off unless both switches are
// set, only for an allow-listed account, capped, never twice for one lead, and it lifts the contact hold only. Invented companies,
// people and keys; a fake Clay; no network.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { addEnrichment } from '../lib/connectors/store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { discoverContact, discoverProviderNote, discoverSources, PROVIDER_EMAIL_LABEL, ROLE_NOT_CONFIRMED } from '../lib/discover/card.ts'
import { discoverStatesForDb } from '../lib/discover/state-db.ts'
import { CLAY, findPaidWorkEmails, type PaidEmailDeps } from '../lib/people/paid-work-email.ts'
import { accountBrief } from '../lib/brief/account-brief.ts'
import { discoverExportFields, withBestPerson } from '../lib/discover/export.ts'
import { bestPeople } from '../lib/people/best-person.ts'
import { ownSiteBuyerRows } from './helpers/own-site-buyer.ts'
import { lookupMessage } from '../lib/discover/missing-field.ts'
import { TRACE_VERSION, TraceRecorder, type Trace } from '../lib/evals/trace.ts'
import { withTraceSteps } from '../lib/evals/steps.ts'
import { trajectSpans } from '../lib/evals/trajectdb.ts'
import { contactRoute } from '../lib/outreach/contact-route.ts'
import { createDraft, LIKELY_NEEDS_CLICK, OutreachError, sendMessage } from '../lib/outreach/service.ts'
import { createSequence, SequenceError } from '../lib/outreach/sequences.ts'
import { leadCardSummary } from '../lib/scan/lead-card.ts'
import { createJob } from '../lib/scan/store.ts'

process.env.DAZL_MASTER_KEY ??= 'a'.repeat(64)
const T = 'workspace', NOW = Math.floor(Date.now() / 1000)
const ENV = { CLAY_API_KEY: 'test-key', DAZL_CLAY_LOOKUP: '1', DAZL_CHATGPT_TEST_USERS: T }
const RUN = 'https://api.clay.com/public/v0/routines/function:t_0tqiktzTADnRzny5QpK/run'
const RESULTS = 'https://api.clay.com/public/v0/routines/run/run-1/results?limit=100'
const SAID = 'found by lookup, not on their website'
type Opts = { person?: string; label?: string; grade?: string; inbox?: boolean; fit?: number; email?: string; job?: string }

function setup(t: TestContext) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const newJob = () => {
    const id = createJob(db, T, { business_name: 'Seller', industry: 'Dental supplies', location: 'Toronto' })
    db.prepare("UPDATE scan_jobs SET attempts = 1, status = 'running' WHERE id = ?").run(id)
    return id
  }
  const job = newJob()
  let n = 0
  const lead = (host: string, o: Opts = {}) => {
    const id = (++n).toString(16).padStart(24, '0')
    db.prepare(`INSERT INTO leads (id, scan_job_id, company, company_domain, source_url, signal, source_kind, fit, confidence)
      VALUES (?, ?, ?, ?, ?, 'Runs a family dental practice with three chairs', 'discover', ?, 90)`).run(id, o.job ?? job, host, host, `https://${host}/`, o.fit ?? 4)
    const add = (kind: string, value: string, label: string | null, path = '') => addEnrichment(db, T, id, { connector: 'discover', kind, value, label, confidence: null, source_url: `https://${host}/${path}`, source_date: '2026-12-25', retrieved_at: NOW })
    add('person', o.person ?? 'Dana Ruiz, Practice Owner', o.label ?? 'named on a public page', 'team')
    add('qualification', o.grade ?? 'MATCH 90/100: a family dental practice with three chairs', null)
    if (o.inbox) add('email', `info@${host}`, 'company inbox printed on its own website', 'contact')
    if (o.email) add('email', o.email, 'email verified on source page', 'contact')
    return id
  }
  const states = async () => Object.fromEntries((await discoverStatesForDb(sqliteDb(db), T, [job])).get(job) ?? [])
  const emails = () => (db.prepare("SELECT lead_id, value FROM lead_enrichments WHERE label = ? ORDER BY lead_id").all(PROVIDER_EMAIL_LABEL) as { lead_id: string; value: string }[])
  const claims = () => db.prepare('SELECT lookup, status FROM connector_claims WHERE connector = ? ORDER BY lookup').all(CLAY) as { lookup: string; status: string }[]
  const rows = (id: string) => db.prepare('SELECT * FROM lead_enrichments WHERE lead_id = ?').all(id) as never[]
  return { db, job, newJob, lead, states, emails, claims, rows }
}

// what lib/people/published-mail-routing.ts records for a domain; catch_all is what a mailbox check records for a domain taking any address
const routed = (db: Database.Database, id: string, host: string, verdict = 'mx_found') => addEnrichment(db, T, id, { connector: 'scan:deliverability', kind: 'deliverability', value: `@${host}|${verdict}`, label: null, confidence: null, source_url: 'https://www.clay.com/', source_date: '2026-12-25', retrieved_at: NOW })

// A fake Clay routine, answering by the company domain each item names: a Work Email, null for none, 'failed' for an item Clay reports
// failed. pending: domains still running when the results are read. status: how the run request itself is answered.
type Answer = string | null | 'failed'
function clay(byDomain: Record<string, Answer>, o: { status?: number; pending?: string[]; unreachable?: boolean } = {}) {
  const asked: { method: string; url: string; key: string | null; body: { items: { id: string; inputs: Record<string, string> }[] } | null }[] = []
  let items: { id: string; inputs: Record<string, string> }[] = []
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET'
    const body = init.body ? JSON.parse(String(init.body)) : null
    asked.push({ method, url, key: new Headers(init.headers).get('clay-api-key'), body })
    if (method === 'POST') {
      if (o.unreachable) throw new TypeError('socket closed')
      if (o.status) return Response.json({ message: 'refused' }, { status: o.status })
      items = body.items
      return Response.json({ routine_run_id: 'run-1', status: 'in_progress' }, { status: 202 })
    }
    const done = items.filter(i => !o.pending?.includes(i.inputs['Company Domain']))
    const data = done.map(i => {
      const a = byDomain[i.inputs['Company Domain']] ?? null
      return a === 'failed' ? { id: i.id, status: 'failed', error: { message: 'enrichment failed' } } : { id: i.id, status: 'complete', result: a === null ? {} : { 'Work Email': a } }
    })
    return o.pending?.length ? Response.json({ routine_run_id: 'run-1', status: 'in_progress', total: items.length, finished: done.length, data }, { status: 202 })
      : Response.json({ routine_run_id: 'run-1', status: 'complete', total: items.length, finished: items.length, data })
  }) as unknown as typeof fetch
  const sent = () => asked.filter(a => a.method === 'POST').flatMap(a => a.body?.items ?? [])
  return { fetchImpl, asked, sent, deps: (more: Partial<PaidEmailDeps> = {}): PaidEmailDeps => ({ env: ENV, fetchImpl, sleep: async () => {}, waitMs: 0, ...more }) }
}
const sum = (s: object) => ({ held: 0, barred: 0, already: 0, over_cap: 0, asked: 0, found: 0, not_theirs: 0, none: 0, uncertain: 0, stopped: null, ...s })

test('a named buyer held only for contact becomes Ready on their own address at the company, and the card says found by lookup', async t => {
  const { db, job, lead, states, emails, rows } = setup(t)
  const id = lead('northwind.example', { person: 'Dr. Dana Ruiz, Practice Owner', inbox: true })
  assert.equal((await states())[id], 'no_contact', 'before: held for its contact')
  const c = clay({ 'northwind.example': ' Dana.Ruiz@northwind.example ' })
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, c.deps()), sum({ held: 1, asked: 1, found: 1 }))
  assert.equal((await states())[id], 'no_contact', "the lookup's word alone is not a mail check")
  routed(db, id, 'northwind.example')
  assert.equal((await states())[id], 'ready_email', 'after the mail-server check: Ready')
  assert.deepEqual(emails(), [{ lead_id: id, value: 'dana.ruiz@northwind.example' }])
  assert.deepEqual(c.asked, [
    { method: 'POST', url: RUN, key: 'test-key', body: { items: [{ id: 'lead-1', inputs: { 'Full Name': 'Dana Ruiz', 'Company Domain': 'northwind.example', 'Company Name': 'northwind.example' } }] } },
    { method: 'GET', url: RESULTS, key: 'test-key', body: null },
  ])
  const enrichments = rows(id)
  assert.equal(discoverSources({ company_domain: 'northwind.example', enrichments }).find(s => s.field === 'email')?.label, 'Email (found by lookup)')
  assert.match(leadCardSummary({ id, company: 'northwind.example', company_domain: 'northwind.example', source_kind: 'discover', source_url: 'https://northwind.example/', signal: 'x', enrichments } as never).contact ?? '',
    /dana\.ruiz@northwind\.example \(found by lookup, not on their website\)$/)
  // the ledger names the lead id, never the person, the address or the key
  const ledger = JSON.stringify([db.prepare('SELECT * FROM connector_audit WHERE connector = ?').all(CLAY), db.prepare('SELECT * FROM connector_claims').all()])
  assert.doesNotMatch(ledger, /ruiz|dana|test-key/i)
})

test('the shared inbox beside a named owner stays shown, not Ready, when the lookup finds nothing, and gives way to their own address, which is Ready', async t => {
  for (const [answer, address, state] of [['dana.ruiz@northwind.example', 'dana.ruiz@northwind.example', 'ready_email'], [null, 'info@northwind.example', 'no_contact']] as const) {
    const { db, job, lead, states, rows } = setup(t)
    const id = lead('northwind.example', { inbox: true })
    await findPaidWorkEmails(sqliteDb(db), T, job, clay({ 'northwind.example': answer }).deps())
    routed(db, id, 'northwind.example')
    assert.equal((await states())[id], state)
    assert.equal(discoverContact({ source_kind: 'discover', company_domain: 'northwind.example', enrichments: rows(id) })?.email?.address, address)
  }
})

test('off unless CLAY_API_KEY and DAZL_CLAY_LOOKUP=1 are both set: nothing is asked, claimed or traced', async t => {
  const { db, job, lead, claims } = setup(t)
  lead('northwind.example')
  const c = clay({ 'northwind.example': 'dana.ruiz@northwind.example' })
  const recorder = new TraceRecorder()
  for (const env of [{}, { CLAY_API_KEY: 'k' }, { DAZL_CLAY_LOOKUP: '1' }, { CLAY_API_KEY: ' ', DAZL_CLAY_LOOKUP: '1' }, { CLAY_API_KEY: 'k', DAZL_CLAY_LOOKUP: 'true' }])
    assert.equal(await withTraceSteps(recorder, () => findPaidWorkEmails(sqliteDb(db), T, job, c.deps({ env: { ...env, DAZL_CHATGPT_TEST_USERS: T } }))), null, JSON.stringify(env))
  assert.deepEqual([c.asked.length, claims().length, recorder.spans.length], [0, 0, 0])
})

test('only an account on the subscription allow-list is looked up', async t => {
  const { db, job, lead, claims } = setup(t)
  lead('northwind.example')
  const c = clay({ 'northwind.example': 'dana.ruiz@northwind.example' })
  for (const listed of [undefined, 'someone-else', `${T},a,b,c`]) {
    const s = await findPaidWorkEmails(sqliteDb(db), T, job, c.deps({ env: { CLAY_API_KEY: 'k', DAZL_CLAY_LOOKUP: '1', DAZL_CHATGPT_TEST_USERS: listed } }))
    assert.deepEqual(s, sum({ skipped: 'account_not_allowed' }), String(listed))
  }
  // a listed workspace that has taken in a second member is not the operator's own any more
  db.prepare("INSERT INTO memberships (tenant_id, member_id, role, created_at) VALUES (?, 'owner', 'owner', 1), (?, 'guest', 'viewer', 1)").run(T, T)
  assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, c.deps()))?.skipped, 'account_not_allowed')
  assert.deepEqual([c.asked.length, claims().length], [0, 0])
})

test('it asks only about leads an address would make Ready, and lifts no other hold', async t => {
  const { db, job, lead, states } = setup(t)
  const held = {
    undated: lead('undated.example', { grade: 'MATCH 60/100: weak fit for this offer' }),
    unfit: lead('unfit.example', { fit: 1 }),
    role: lead('role.example', { label: ROLE_NOT_CONFIRMED }),
    assistant: lead('assistant.example', { person: 'Dana Ruiz, Executive Assistant' }),
    nobody: lead('nobody.example', { person: 'Practice Owner' }),
  }
  lead('has.example', { email: 'dana.ruiz@has.example' })
  const before = await states()
  const c = clay(Object.fromEntries(['undated', 'unfit', 'role', 'assistant', 'nobody', 'has'].map(h => [`${h}.example`, `dana.ruiz@${h}.example`])))
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, c.deps()), sum({}))
  assert.equal(c.asked.length, 0)
  assert.deepEqual(await states(), before)
  for (const id of Object.values(held)) assert.notEqual(before[id], 'ready_email')
})

test('only an address with the person\'s own name at the company\'s own domain is kept', async t => {
  const { db, job, lead, emails, claims } = setup(t)
  const wrong = { 'elsewhere.example': 'dana.ruiz@oldjob.example', 'colleague.example': 'sam.lee@colleague.example', 'namesake.example': 'david.ruiz@namesake.example', 'shared.example': 'info@shared.example', 'webmail.example': 'dana.ruiz@gmail.com' }
  for (const host of Object.keys(wrong)) lead(host)
  lead('empty.example'); lead('garbled.example'); const own = lead('own.example')
  const c = clay({ ...wrong, 'empty.example': null, 'garbled.example': 'dana ruiz at garbled', 'own.example': 'druiz@own.example' })
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, c.deps()), sum({ held: 8, asked: 8, found: 1, not_theirs: 5, none: 2 }))
  assert.deepEqual(emails(), [{ lead_id: own, value: 'druiz@own.example' }])
  assert.deepEqual(claims().map(r => r.status).sort(), ['empty', 'empty', 'ok', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected'])
})

test('the workspace rules are asked before the lookup and again with the address', async t => {
  const { db, job, lead, emails } = setup(t)
  const barred = lead('barred.example'), refused = lead('refused.example'), fine = lead('fine.example')
  const c = clay(Object.fromEntries(['barred', 'refused', 'fine'].map(h => [`${h}.example`, `dana.ruiz@${h}.example`])))
  const s = await findPaidWorkEmails(sqliteDb(db), T, job, c.deps({ allowed: (id, _name, email) => id !== barred && !(id === refused && email) }))
  assert.deepEqual([s?.barred, s?.asked, s?.found, s?.not_theirs], [1, 2, 1, 1])
  assert.deepEqual(c.sent().map(i => i.inputs['Company Domain']).sort(), ['fine.example', 'refused.example'])
  assert.deepEqual(emails().map(e => e.lead_id), [fine])
})

test('at most 40 a search, across its attempts, and the best fits first', async t => {
  const { db, job, lead } = setup(t)
  for (let i = 0; i < 45; i++) lead(`c${i}.example`, { fit: i === 44 ? 5 : 3 })
  const c = clay({})
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, c.deps()), sum({ held: 45, asked: 40, none: 40, over_cap: 5 }))
  assert.equal(c.sent()[0].inputs['Company Domain'], 'c44.example', 'the best fit is asked about first')
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, c.deps()), sum({ held: 45, already: 40, over_cap: 5 }), 'a retried search gets no second allowance')
  assert.equal(c.sent().length, 40)
})

test('at most 80 a day across every workspace; lookups older than a day do not count', async t => {
  const { db, job, lead, claims } = setup(t)
  for (let i = 0; i < 8; i++) lead(`c${i}.example`)
  const claim = db.prepare("INSERT INTO connector_claims (tenant_id, connector, scan_job_id, lookup, status, claimed_at) VALUES ('other', ?, 'x', ?, 'ok', ?)")
  for (let i = 0; i < 75; i++) claim.run(CLAY, `work_email lead:today${i}`, NOW - 3_600)
  for (let i = 0; i < 300; i++) claim.run(CLAY, `work_email lead:old${i}`, NOW - 86_400 - 60)
  const c = clay({})
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, c.deps()), sum({ held: 8, asked: 5, none: 5, over_cap: 3 }))
  assert.equal(claims().filter(r => r.lookup.includes('00000')).length, 5)
})

test('a day holds two full searches of 40; a third search that day asks nobody', async t => {
  const { db, job, newJob, lead } = setup(t)
  const jobs = [job, newJob(), newJob()]
  jobs.forEach((j, n) => { for (let i = 0; i < 45; i++) lead(`s${n}c${i}.example`, { job: j }) })
  const c = clay({})
  const full = sum({ held: 45, asked: 40, none: 40, over_cap: 5 })
  for (const [j, want] of [[jobs[0], full], [jobs[1], full], [jobs[2], sum({ held: 45, over_cap: 45 })]] as const)
    assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, j, c.deps()), want)
  assert.equal(c.sent().length, 80)
})

test('never twice for one lead, and a failed or unfinished answer is held as possibly charged', async t => {
  const { db, job, lead, claims, emails } = setup(t)
  lead('none.example'); lead('broken.example'); lead('slow.example'); const done = lead('done.example')
  const c = clay({ 'broken.example': 'failed', 'slow.example': 'dana.ruiz@slow.example', 'done.example': 'dana.ruiz@done.example' }, { pending: ['slow.example'] })
  const recorder = new TraceRecorder()
  const s = await withTraceSteps(recorder, () => findPaidWorkEmails(sqliteDb(db), T, job, c.deps()))
  assert.deepEqual(s, sum({ held: 4, asked: 4, found: 1, none: 1, uncertain: 2 }), 'the finished items of an unfinished run are read')
  assert.deepEqual(emails().map(e => e.lead_id), [done])
  assert.deepEqual(claims().map(r => r.status).sort(), ['empty', 'ok', 'reserved', 'reserved'])
  assert.equal(recorder.spans[0].error, 'clay_no_answer', 'a step that got no answer is a failed step')
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, c.deps()), sum({ held: 3, already: 3 }))
  assert.equal(c.sent().length, 4)
})

test('a refused run stops the lookup, is a failed step, and gives every claim back: nothing was sent', async t => {
  for (const [status, why] of [[401, 'auth'], [403, 'auth'], [429, 'rate_limited'], [400, 'refused'], [404, 'refused']] as const) {
    const { db, job, lead, claims } = setup(t)
    for (let i = 0; i < 3; i++) lead(`c${i}.example`)
    const recorder = new TraceRecorder()
    const s = await withTraceSteps(recorder, () => findPaidWorkEmails(sqliteDb(db), T, job, clay({}, { status }).deps()))
    assert.deepEqual(s, sum({ held: 3, stopped: why }), String(status))
    assert.equal(recorder.spans[0].error, `clay_${why}`)
    assert.deepEqual(claims(), [], String(status))
    assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, clay({}).deps()))?.asked, 3, 'the next attempt may ask: nothing ran')
  }
})

test('an unreachable Clay keeps every claim: the run may have started', async t => {
  const { db, job, lead, claims } = setup(t)
  for (let i = 0; i < 3; i++) lead(`c${i}.example`)
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, clay({}, { unreachable: true }).deps()), sum({ held: 3, asked: 3, uncertain: 3 }))
  assert.deepEqual(claims().map(r => r.status), ['reserved', 'reserved', 'reserved'])
})

test('the trace step holds counts only: no name, address, company or key, in the trace or its TrajectDB copy', async t => {
  const { db, job, lead } = setup(t)
  lead('northwind.example'); lead('southwind.example')
  const recorder = new TraceRecorder()
  const s = await withTraceSteps(recorder, () => findPaidWorkEmails(sqliteDb(db), T, job, clay({ 'northwind.example': 'dana.ruiz@northwind.example' }).deps()))
  const [step] = recorder.spans
  assert.deepEqual([recorder.spans.length, step.kind, step.name, step.error], [1, 'lookup', 'clay.work_email', undefined])
  assert.deepEqual(step.output, s)
  const trace: Trace = { v: TRACE_VERSION, kind: 'dazl.trace', id: 'trace-1', path: 'scan.discovery', synthetic: true, redacted: false, started_at: '2026-12-25T12:00:00Z', agent: { commit: null }, input: { request: 'Dental clinics', as_of: '2026-12-25' }, spans: recorder.spans }
  const copy = trajectSpans({ id: 'trace-1', job_id: job, attempt: 1, created_at: NOW }, trace).find(x => x.name === 'clay.work_email')
  const value = (k: string) => (copy?.attributes.find(a => a.key === k)?.value as { intValue?: string } | undefined)?.intValue
  assert.deepEqual([value('dazl.lookup.held'), value('dazl.lookup.asked'), value('dazl.lookup.found'), value('dazl.lookup.none')], ['2', '2', '1', '1'])
  assert.doesNotMatch(JSON.stringify([recorder.spans, copy]), /ruiz|dana|northwind|southwind|test-key/i)
})

test('a catch-all domain is flagged on the card and still Ready; a printed address there keeps its rule', async t => {
  const { db, job, lead, states, rows } = setup(t)
  const id = lead('northwind.example')
  await findPaidWorkEmails(sqliteDb(db), T, job, clay({ 'northwind.example': 'dana.ruiz@northwind.example' }).deps())
  routed(db, id, 'northwind.example', 'catch_all')
  assert.equal((await states())[id], 'ready_email')
  assert.equal(discoverProviderNote({ source_kind: 'discover', company_domain: 'northwind.example', enrichments: rows(id) }), `${SAID}; catch-all domain`)
  const printed = lead('printed.example', { email: 'dana.ruiz@printed.example' })
  routed(db, printed, 'printed.example', 'catch_all')
  assert.equal((await states())[printed], 'no_contact', 'the lookup rule does not loosen the rule for a printed address')
  assert.equal(discoverProviderNote({ source_kind: 'discover', company_domain: 'printed.example', enrichments: rows(printed) }), null)
})

test('an address the lookup found is never sent automatically, and no timed sequence is set up on it', async t => {
  const { db, job, lead } = setup(t)
  const id = lead('northwind.example')
  await findPaidWorkEmails(sqliteDb(db), T, job, clay({ 'northwind.example': 'dana.ruiz@northwind.example' }).deps())
  routed(db, id, 'northwind.example')
  // a dated, quoted signal, as test/p1-likely-email-draft.test.ts gives a lead it drafts to
  db.prepare(`UPDATE leads SET name = 'Dana Ruiz', score = 85, evidence_excerpt = 'Runs a family dental practice with three chairs', event_date = ?, date_status = 'verified', intent = 4, why = 'expanding' WHERE id = ?`)
    .run(new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10), id)
  db.prepare("UPDATE scan_jobs SET status = 'done', query = 'Dental clinics', seller = 'Clinic fit-out contractor' WHERE id = ?").run(job)
  const code = (fn: () => unknown) => { try { fn(); return 'created' } catch (e) { if (e instanceof OutreachError || e instanceof SequenceError) return e.code; throw e } }
  const mid = createDraft(db, T, id, 'Seller', { manual: true })
  let sent = 0
  await assert.rejects(sendMessage(db, T, mid, { authorize: () => null, sendFn: (async () => { sent++; return { id: 'g', threadId: 't' } }) as never }), (e: unknown) => e instanceof OutreachError && e.code === LIKELY_NEEDS_CLICK)
  assert.equal(sent, 0)
  assert.equal(code(() => createSequence(db, T, mid)), LIKELY_NEEDS_CLICK, 'no timed sequence either')
})

test('no surface says a looked-up address was published: the brief, the card route and the lookup message', () => {
  const row = (kind: string, value: string, label: string | null, source_url: string) => ({ connector: 'discover', kind, value, label, source_url, confidence: null, source_date: '2026-12-25', retrieved_at: NOW })
  const site = 'northwind.example', address = `dana.ruiz@${site}`
  const enrichments = [row('person', 'Dana Ruiz, Practice Owner', 'named on a public page', `https://${site}/team`), row('email', address, PROVIDER_EMAIL_LABEL, 'https://www.clay.com/'),
    // the company's own site is settled: the strongest case for the old "printed on the company website" wording
    { ...row('domain', site, 'own domain', `https://${site}/`), connector: 'sitecrawl' }]
  const lead = { id: 'a'.repeat(24), company: 'Northwind Dental', company_domain: site, name: 'Dana Ruiz', contact: null, source_kind: 'discover', source_url: `https://${site}/`, signal: 'Runs a dental practice', enrichments }
  const route = contactRoute(lead as never, { name: 'Dana Ruiz', title: null, roleRelevant: true }, NOW * 1000, { address, source: 'https://www.clay.com/' })
  const said = [JSON.stringify(accountBrief(lead as never, enrichments as never)), route.provenance.text, route.personRoute.text]
  for (const text of said) assert.doesNotMatch(text, /printed on|published address|Published:/i)
  assert.match(said[0], /Work email found by lookup, not on their website: dana\.ruiz@/)
  assert.match(route.provenance.text, /found by lookup, not on their website/)
  assert.match(lookupMessage('email', 'already_present', address), /^Work email found/)
})

test('an address the company prints is preferred to the looked-up one', () => {
  const row = (value: string, label: string, source_url: string) => ({ connector: 'discover', kind: 'email', value, label, source_url })
  const c = discoverContact({ source_kind: 'discover', name: 'Dana Ruiz', company_domain: 'northwind.example', enrichments: [
    row('druiz@northwind.example', PROVIDER_EMAIL_LABEL, 'https://www.clay.com/'), row('dana@northwind.example', 'email verified on source page', 'https://northwind.example/team')] })
  assert.equal(c?.email?.address, 'dana@northwind.example')
})

test('the spreadsheet says the address was found by lookup', async t => {
  const { db, job, lead } = setup(t)
  const id = lead('northwind.example')
  await findPaidWorkEmails(sqliteDb(db), T, job, clay({ 'northwind.example': 'dana.ruiz@northwind.example' }).deps())
  const row = (await discoverExportFields(sqliteDb(db), T, [{ lead_id: id, source_kind: 'discover' }])).get(id)
  assert.equal(row?.contact, 'dana.ruiz@northwind.example')
  assert.match(row?.best_person_found_via ?? '', /email found by lookup, not on their website$/)
})

test('the spreadsheet still says so when the company site also names the buyer', async t => {
  // the export then keeps the site's person columns and takes only the contact from the lookup (app/api/leads/export/route.ts)
  const { db, job, lead } = setup(t)
  const id = lead('northwind.example')
  // as the crawl stores a team page that links no profile: the person row has no label (lib/people/site-profile.ts listedProfileLabel)
  for (const r of ownSiteBuyerRows('northwind.example', { name: 'Dana Ruiz', title: 'Practice Owner' })) addEnrichment(db, T, id, r.kind === 'person' ? { ...r, label: null } : r)
  await findPaidWorkEmails(sqliteDb(db), T, job, clay({ 'northwind.example': 'dana.ruiz@northwind.example' }).deps())
  const best = (await bestPeople(sqliteDb(db), T, [{ lead_id: id, job_id: job }])).get(id)
  assert.equal(best?.best_person, 'Dana Ruiz')
  const row = withBestPerson(best, (await discoverExportFields(sqliteDb(db), T, [{ lead_id: id, source_kind: 'discover' }])).get(id), { contact: null, name: '' })
  assert.equal(row?.contact, 'dana.ruiz@northwind.example')
  assert.match(String(row?.best_person_found_via), /email found by lookup, not on their website$/)
})
