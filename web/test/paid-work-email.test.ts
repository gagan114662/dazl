// Owner decision 2026-12-25: a paid lookup finds the work email of a named buyer whose address no page prints. Off by default, capped,
// and it lifts the contact hold only. Invented companies, people and keys; a fake fetch; no network.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { addEnrichment } from '../lib/connectors/store.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { discoverContact, discoverSources, PROVIDER_EMAIL_LABEL, ROLE_NOT_CONFIRMED } from '../lib/discover/card.ts'
import { discoverStatesForDb } from '../lib/discover/state-db.ts'
import { findPaidWorkEmails, PROSPEO } from '../lib/people/paid-work-email.ts'
import { accountBrief } from '../lib/brief/account-brief.ts'
import { discoverExportFields } from '../lib/discover/export.ts'
import { lookupMessage } from '../lib/discover/missing-field.ts'
import { contactRoute } from '../lib/outreach/contact-route.ts'
import { prospeoWorkEmail } from '../lib/people/prospeo.ts'
import { createJob } from '../lib/scan/store.ts'

const T = 'workspace', NOW = Math.floor(Date.now() / 1000)
const ENV = { DAZL_PAID_VENDORS: 'prospeo', PROSPEO_API_KEY: 'test-key' }
type Opts = { person?: string; label?: string; grade?: string; inbox?: boolean; fit?: number; email?: string }

function setup(t: TestContext) {
  const db = new Database(':memory:')
  t.after(() => db.close())
  migrateAllSqlite(db)
  const job = createJob(db, T, { business_name: 'Seller', industry: 'Dental supplies', location: 'Toronto' })
  db.prepare("UPDATE scan_jobs SET attempts = 1, status = 'running' WHERE id = ?").run(job)
  let n = 0
  const lead = (host: string, o: Opts = {}) => {
    const id = (++n).toString(16).padStart(24, '0')
    db.prepare(`INSERT INTO leads (id, scan_job_id, company, company_domain, source_url, signal, source_kind, fit, confidence)
      VALUES (?, ?, ?, ?, ?, 'Runs a family dental practice with three chairs', 'discover', ?, 90)`).run(id, job, host, host, `https://${host}/`, o.fit ?? 4)
    const add = (kind: string, value: string, label: string | null, path = '') => addEnrichment(db, T, id, { connector: 'discover', kind, value, label, confidence: null, source_url: `https://${host}/${path}`, source_date: '2026-12-25', retrieved_at: NOW })
    add('person', o.person ?? 'Dana Ruiz, Practice Owner', o.label ?? 'named on a public page', 'team')
    add('qualification', o.grade ?? 'MATCH 90/100: a family dental practice with three chairs', null)
    if (o.inbox) add('email', `info@${host}`, 'company inbox printed on its own website', 'contact')
    if (o.email) add('email', o.email, 'email verified on source page', 'contact')
    return id
  }
  const states = async () => Object.fromEntries((await discoverStatesForDb(sqliteDb(db), T, [job])).get(job) ?? [])
  const emails = () => (db.prepare("SELECT lead_id, value FROM lead_enrichments WHERE label = ? ORDER BY lead_id").all(PROVIDER_EMAIL_LABEL) as { lead_id: string; value: string }[])
  return { db, job, lead, states, emails }
}

// what lib/people/published-mail-routing.ts records for a domain with a mail server
const routed = (db: Database.Database, id: string, host: string) => addEnrichment(db, T, id, { connector: 'scan:deliverability', kind: 'deliverability', value: `@${host}|mx_found`, label: null, confidence: null, source_url: 'https://prospeo.io/', source_date: '2026-12-25', retrieved_at: NOW })
const found = (email: string, extra: object = {}) => ({ error: false, free_enrichment: false, person: { email: { status: 'VERIFIED', revealed: true, email } }, ...extra })
// answers by company website; records every request
function vendor(answers: Record<string, { status?: number; body: unknown; after?: string }>) {
  const asked: { url: string; key: string | null; body: { only_verified_email: boolean; enrich_mobile: boolean; data: { full_name: string; company_website: string } } }[] = []
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    asked.push({ url, key: new Headers(init.headers).get('X-KEY'), body })
    const a: { status?: number; body: unknown; after?: string } = answers[body.data.company_website] ?? { status: 400, body: { error: true, error_code: 'NO_MATCH' } }
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200, ...(a.after ? { headers: { 'retry-after': a.after } } : {}) })
  }) as unknown as typeof fetch
  return { fetchImpl, asked }
}

test('a named buyer held only for contact becomes Ready on a verified address at the company, and the card says where it came from', async t => {
  const { db, job, lead, states, emails } = setup(t)
  const id = lead('northwind.example', { person: 'Dr. Dana Ruiz, Practice Owner', inbox: true })
  assert.equal((await states())[id], 'no_contact', 'before: held for its contact')
  const v = vendor({ 'northwind.example': { body: found('Dana.Ruiz@northwind.example') } })
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: v.fetchImpl }), { asked: 1, found: 1, stopped: null })
  assert.equal((await states())[id], 'no_contact', "Prospeo's word alone is not a mail check")
  routed(db, id, 'northwind.example')
  assert.equal((await states())[id], 'ready_email', 'after the mail-server check: Ready')
  assert.deepEqual(emails(), [{ lead_id: id, value: 'dana.ruiz@northwind.example' }])
  assert.deepEqual(v.asked, [{ url: 'https://api.prospeo.io/enrich-person', key: 'test-key', body: { only_verified_email: true, enrich_mobile: false, data: { full_name: 'Dana Ruiz', company_website: 'northwind.example' } } }])
  const rows = db.prepare('SELECT * FROM lead_enrichments WHERE lead_id = ?').all(id) as never[]
  assert.equal(discoverSources({ company_domain: 'northwind.example', enrichments: rows }).find(s => s.field === 'email')?.label, 'Email (from Prospeo)')
  // the ledger names the lead id, never the person or the address
  const ledger = JSON.stringify(db.prepare('SELECT * FROM connector_audit WHERE connector = ?').all(PROSPEO))
  assert.doesNotMatch(ledger, /ruiz|dana|test-key/i)
})

test('#2704 the shared inbox beside a named owner stays the way in when the lookup finds nothing, and gives way to their own address', async t => {
  for (const [answer, address] of [[found('dana.ruiz@northwind.example'), 'dana.ruiz@northwind.example'], [{ error: true, error_code: 'NO_MATCH' }, 'info@northwind.example']] as const) {
    const { db, job, lead, states } = setup(t)
    const id = lead('northwind.example', { inbox: true })
    await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: vendor({ 'northwind.example': { body: answer } }).fetchImpl })
    routed(db, id, 'northwind.example')
    assert.equal((await states())[id], 'ready_email')
    const enrichments = db.prepare('SELECT * FROM lead_enrichments WHERE lead_id = ?').all(id) as never[]
    assert.equal(discoverContact({ source_kind: 'discover', company_domain: 'northwind.example', enrichments })?.email?.address, address)
  }
})

test('off by default: no vendor named, or no key, asks nothing', async t => {
  const { db, job, lead } = setup(t)
  lead('northwind.example')
  const v = vendor({ 'northwind.example': { body: found('dana.ruiz@northwind.example') } })
  for (const env of [{ DAZL_PAID_VENDORS: '', PROSPEO_API_KEY: 'k' }, { DAZL_PAID_VENDORS: 'apollo', PROSPEO_API_KEY: 'k' }, { DAZL_PAID_VENDORS: 'prospeo' }, { DAZL_PAID_VENDORS: 'prospeo', PROSPEO_API_KEY: ' ' }])
    assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, { env, fetchImpl: v.fetchImpl })).asked, 0)
  assert.equal(v.asked.length, 0)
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
  const v = vendor(Object.fromEntries(['undated', 'unfit', 'role', 'assistant', 'nobody', 'has'].map(h => [`${h}.example`, { body: found(`dana.ruiz@${h}.example`) }])))
  await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: v.fetchImpl })
  assert.equal(v.asked.length, 0)
  assert.deepEqual(await states(), before)
  for (const id of Object.values(held)) assert.notEqual(before[id], 'ready_email')
})

test('an address that is not this person at this company is never kept, and its credit still counts', async t => {
  const { db, job, lead, emails } = setup(t)
  const wrong = { 'elsewhere.example': 'dana.ruiz@oldjob.example', 'colleague.example': 'sam.lee@colleague.example', 'shared.example': 'info@shared.example' }
  for (const host of Object.keys(wrong)) lead(host)
  lead('unverified.example'); lead('hidden.example')
  const v = vendor({ ...Object.fromEntries(Object.entries(wrong).map(([h, e]) => [h, { body: found(e) }])),
    'unverified.example': { body: { error: false, person: { email: { status: 'UNVERIFIED', revealed: true, email: 'dana.ruiz@unverified.example' } } } },
    'hidden.example': { body: { error: false, person: { email: { status: 'VERIFIED', revealed: false, email: 'dana.*****@hidden.example' } } } } })
  assert.deepEqual(await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: v.fetchImpl }), { asked: 5, found: 0, stopped: null })
  assert.deepEqual(emails(), [])
  assert.equal((db.prepare('SELECT SUM(results) AS n FROM connector_audit WHERE connector = ?').get(PROSPEO) as { n: number }).n, 3)
})

test('the workspace rules are asked before the lookup and again with the address', async t => {
  const { db, job, lead, emails } = setup(t)
  const barred = lead('barred.example'), refused = lead('refused.example'), fine = lead('fine.example')
  const v = vendor(Object.fromEntries(['barred', 'refused', 'fine'].map(h => [`${h}.example`, { body: found(`dana.ruiz@${h}.example`) }])))
  await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: v.fetchImpl, allowed: (id, _name, email) => id !== barred && !(id === refused && email) })
  assert.deepEqual(v.asked.map(a => a.body.data.company_website).sort(), ['fine.example', 'refused.example'])
  assert.deepEqual(emails().map(e => e.lead_id), [fine])
})

test('both caps hold, across searches and workspaces, and a bad cap means none', async t => {
  const { db, job, lead } = setup(t)
  for (let i = 0; i < 6; i++) lead(`c${i}.example`, { fit: i === 5 ? 5 : 3 })
  const v = vendor(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`c${i}.example`, { body: found(`dana.ruiz@c${i}.example`) }])))
  for (const bad of ['-1', 'many', '1.5']) assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, { env: { ...ENV, DAZL_WORK_EMAIL_MONTHLY: bad }, fetchImpl: v.fetchImpl })).asked, 0, bad)
  const one = { env: { ...ENV, DAZL_WORK_EMAIL_PER_SEARCH: '1' }, fetchImpl: v.fetchImpl }
  assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, one)).asked, 1)
  assert.equal(v.asked[0].body.data.company_website, 'c5.example', 'the best fit is asked about first')
  assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, one)).asked, 0, 'a retried search does not get a second allowance')
  // another workspace's credit counts against the same monthly cap
  db.prepare("INSERT INTO connector_audit (id, tenant_id, connector, lookup, status, results) VALUES ('x', 'other', ?, 'work_email', 'ok', 1)").run(PROSPEO)
  const second = await findPaidWorkEmails(sqliteDb(db), T, job, { env: { ...ENV, DAZL_WORK_EMAIL_MONTHLY: '4' }, fetchImpl: v.fetchImpl })
  assert.deepEqual([second.asked, second.stopped, v.asked.length], [2, 'monthly_cap', 3])
})

test('the same search never asks twice, and an unreadable answer is held as possibly charged', async t => {
  const { db, job, lead } = setup(t)
  lead('none.example'); lead('broken.example')
  const v = vendor({ 'broken.example': { status: 500, body: { error: true, error_code: 'INTERNAL_ERROR' } } })
  assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: v.fetchImpl })).asked, 2)
  assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: v.fetchImpl })).asked, 0)
  assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, { env: { ...ENV, DAZL_WORK_EMAIL_MONTHLY: '1' }, fetchImpl: v.fetchImpl })).stopped, 'monthly_cap', 'the uncertain call uses a credit')
})

test('a refused key, spent credits or a rate limit stops the pass and is not counted as spend', async t => {
  for (const [why, answer] of [['auth', { status: 400, body: { error: true, error_code: 'INVALID_API_KEY' } }], ['no_credits', { status: 400, body: { error: true, error_code: 'INSUFFICIENT_CREDITS' } }], ['rate_limited', { status: 429, body: {}, after: '60' }]] as const) {
    const { db, job, lead } = setup(t)
    for (let i = 0; i < 9; i++) lead(`c${i}.example`)
    const v = vendor(Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`c${i}.example`, answer])))
    assert.equal((await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: v.fetchImpl })).stopped, why)
    assert.ok(v.asked.length <= 3, `${why}: only the calls already running`)
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM connector_audit WHERE connector = ? AND (results > 0 OR status IN ('reserved', 'uncertain'))").get(PROSPEO) as { n: number }).n, 0, why)
  }
})

test('no surface says a provider address was published: the brief, the card route and the lookup message', async () => {
  const row = (kind: string, value: string, label: string | null, source_url: string) => ({ connector: 'discover', kind, value, label, source_url, confidence: null, source_date: '2026-12-25', retrieved_at: NOW })
  const site = 'northwind.example', address = `dana.ruiz@${site}`
  const enrichments = [row('person', 'Dana Ruiz, Practice Owner', 'named on a public page', `https://${site}/team`), row('email', address, PROVIDER_EMAIL_LABEL, 'https://prospeo.io/'),
    // the company's own site is settled: the strongest case for the old "printed on the company website" wording
    { ...row('domain', site, 'own domain', `https://${site}/`), connector: 'sitecrawl' }]
  const lead = { id: 'a'.repeat(24), company: 'Northwind Dental', company_domain: site, name: 'Dana Ruiz', contact: null, source_kind: 'discover', source_url: `https://${site}/`, signal: 'Runs a dental practice', enrichments }
  const route = contactRoute(lead as never, { name: 'Dana Ruiz', title: null, roleRelevant: true }, NOW * 1000, { address, source: 'https://prospeo.io/' })
  const said = [JSON.stringify(accountBrief(lead as never, enrichments as never)), route.provenance.text, route.personRoute.text]
  for (const text of said) { assert.doesNotMatch(text, /printed on|published address|Published:/i); }
  assert.match(said[0], /Work email found by Prospeo, not published by the company: dana\.ruiz@/)
  assert.match(route.provenance.text, /found by Prospeo, not published by the company/)
  assert.match(lookupMessage('email', 'already_present', address), /^Work email found/)
})

test('an answer about another person is refused even when the address could be theirs, and its credit counts', async t => {
  const { db, job, lead, emails } = setup(t)
  const hosts = { 'david.example': 'David Ruiz', 'married.example': 'Dana Smith', 'short.example': 'Daniella Ruiz', 'same.example': 'Dana M. Ruiz' }
  for (const h of Object.keys(hosts)) lead(h, h === 'short.example' ? { person: 'Dani Ruiz, Practice Owner' } : {})
  const v = vendor(Object.fromEntries(Object.entries(hosts).map(([h, full_name]) => [h, { body: { error: false, person: { full_name, email: { status: 'VERIFIED', revealed: true, email: `druiz@${h}` } } } }])))
  await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: v.fetchImpl })
  assert.deepEqual(emails().map(e => e.value).sort(), ['druiz@same.example', 'druiz@short.example'])
  assert.equal((db.prepare('SELECT SUM(results) AS n FROM connector_audit WHERE connector = ?').get(PROSPEO) as { n: number }).n, 4)
})

test('an address the company prints is preferred to the provider one', () => {
  const row = (value: string, label: string, source_url: string) => ({ connector: 'discover', kind: 'email', value, label, source_url })
  const c = discoverContact({ source_kind: 'discover', name: 'Dana Ruiz', company_domain: 'northwind.example', enrichments: [
    row('druiz@northwind.example', PROVIDER_EMAIL_LABEL, 'https://prospeo.io/'), row('dana@northwind.example', 'email verified on source page', 'https://northwind.example/team')] })
  assert.equal(c?.email?.address, 'dana@northwind.example')
})

test('a short rate limit is waited out once; an answer of another shape is uncertain, never a miss', async () => {
  const answers = [new Response('', { status: 429, headers: { 'retry-after': '0' } }), Response.json(found('dana.ruiz@northwind.example'))]
  const who = { name: 'Dana Ruiz', website: 'northwind.example' }
  assert.equal((await prospeoWorkEmail(who, 'k', (async () => answers.shift()!) as unknown as typeof fetch)).status, 'found')
  let calls = 0
  const limited = (after: string) => (async () => { calls++; return new Response('', { status: 429, headers: { 'retry-after': after } }) }) as unknown as typeof fetch
  assert.deepEqual([await prospeoWorkEmail(who, 'k', limited('0')), calls], [{ status: 'stop', why: 'rate_limited' }, 2])
  assert.deepEqual([await prospeoWorkEmail(who, 'k', limited('60')), calls], [{ status: 'stop', why: 'rate_limited' }, 3], 'a long wait is not taken')
  assert.equal((await prospeoWorkEmail(who, 'k', (async () => Response.json({ error: false, response: {} })) as unknown as typeof fetch)).status, 'uncertain')
})

test('the spreadsheet says the address was not published', async t => {
  const { db, job, lead } = setup(t)
  const id = lead('northwind.example')
  await findPaidWorkEmails(sqliteDb(db), T, job, { env: ENV, fetchImpl: vendor({ 'northwind.example': { body: found('dana.ruiz@northwind.example') } }).fetchImpl })
  const row = (await discoverExportFields(sqliteDb(db), T, [{ lead_id: id, source_kind: 'discover' }])).get(id)
  assert.equal(row?.contact, 'dana.ruiz@northwind.example')
  assert.match(row?.best_person_found_via ?? '', /email found by Prospeo, not published by the company$/)
})

test('a network failure is uncertain, never a miss', async () => {
  const boom = (async () => { throw new TypeError('socket closed') }) as unknown as typeof fetch
  assert.deepEqual(await prospeoWorkEmail({ name: 'Dana Ruiz', website: 'northwind.example' }, 'k', boom), { status: 'uncertain' })
})
