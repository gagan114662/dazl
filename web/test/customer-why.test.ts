// `npm run why:customers` (lib/evals/customer-why.ts, scripts/why-customers.mts): how far customers get, on a real SQLite store with
// invented rows. Test accounts and unconfirmed addresses must never read as customers lost, and nothing private may be printed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { customerReport, readCustomers, STEPS, type Customers } from '../lib/evals/customer-why.ts'
import { snapshotSignalContext } from '../lib/outreach/attribution.ts'
import { skip } from '../lib/outreach/service.ts'
import { acceptInvitation, createInvitation } from '../lib/workspace-members.ts'
import { createPersonalWorkspace } from '../lib/workspaces.ts'

const NOW = 1_800_000_000, DAY = 86400
function store() {
  const raw = new Database(':memory:'); migrateAllSqlite(raw)
  let n = 0
  const user = (id: string, o: { email?: string; ok?: number | null; must?: number; at?: number } = {}) => {
    raw.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt, created_at, email_verified_at, email_confirmation_required) VALUES (?, ?, 'n', 'b', 'x', 'y', ?, ?, ?)")
      .run(id, o.email ?? `${id}@customer-mail.com`, o.at ?? NOW - DAY, o.ok === undefined ? NOW - DAY : o.ok, o.must ?? 1)
  }
  const search = (who: string, status = 'done', o: { error?: string | null; industry?: string } = {}) => {
    const id = `job-${++n}`
    raw.prepare("INSERT INTO scan_jobs (id, user_id, status, business_name, industry, location, query, error, created_at) VALUES (?, ?, 'running', 'b', ?, ?, 'secret request', ?, ?)")
      .run(id, who, o.industry ?? 'i', o.industry ?? 'l', o.error ?? null, NOW - DAY)
    return { id, end: () => raw.prepare('UPDATE scan_jobs SET status = ? WHERE id = ?').run(status, id) }
  }
  const lead = (job: string) => {
    const id = `lead-${++n}`
    raw.prepare("INSERT INTO leads (id, scan_job_id, company, signal, source_url, created_at, confidence) VALUES (?, ?, 'Secret Co', 's', ?, ?, 80)").run(id, job, `https://press.example/${n}`, NOW - DAY)
    return id
  }
  const mail = (who: string, leadId: string, o: { status?: string; sent?: number; hash?: string; hold?: string; error?: string; test?: number } = {}) => {
    const id = `msg-${++n}`
    raw.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, status, approved_hash, sent_at, hold_reason, error, test, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, who, leadId, 'buyer@secret.example', 'Hello there', 'A body that is long enough to store.', o.status ?? 'draft', o.hash ?? null, o.sent ?? null, o.hold ?? null, o.error ?? null, o.test ?? 0, NOW - DAY)
    return id
  }
  /** a search that finished with one lead */
  const found = (who: string) => { const j = search(who), l = lead(j.id); j.end(); return l }
  const read = (env: Record<string, string> = {}) => readCustomers(sqliteDb(raw), sqliteDb(raw), { now: NOW, days: 30, env })
  return { raw, user, search, lead, mail, found, read }
}

test('each customer is counted at the furthest step they reached', async () => {
  const s = store()
  for (const id of ['confirmed-only', 'searching', 'has-leads', 'drafting', 'sender', 'answered']) s.user(id)
  s.search('searching')
  s.found('has-leads')
  s.mail('drafting', s.found('drafting'))
  s.mail('sender', s.found('sender'), { status: 'sent', hash: 'h', sent: NOW })
  const m = s.mail('answered', s.found('answered'), { status: 'sent', hash: 'h', sent: NOW })
  s.raw.prepare("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, from_email, excerpt, classification, received_at, outreach_message_id) VALUES ('g', 'answered', 't', 'b@secret.example', 'yes', 'positive', ?, ?)").run(NOW, m)
  const c = await s.read()
  assert.equal(c.accounts, 6)
  assert.deepEqual(c.reached, { confirmed: 6, searched: 5, search_finished: 4, got_leads: 4, mailbox: 0, drafted: 3, approved: 2, sent: 2, replied: 1 })
  assert.deepEqual(c.stopped, { confirmed: 1, searched: 1, search_finished: 0, got_leads: 1, mailbox: 0, drafted: 1, approved: 0, sent: 1, replied: 1 })
  assert.equal(STEPS.reduce((n, k) => n + c.stopped[k], 0), c.accounts, 'every customer stops somewhere, once')
})

test('invented addresses, test accounts and the owner\'s own accounts are never customers lost', async () => {
  const s = store()
  s.user('real')
  for (let i = 0; i < 40; i++) s.user(`bot-${i}`, { ok: null })
  s.user('fixture', { email: 'someone@example.com' })
  s.user('operator'); s.user('growth'); s.user('old', { at: NOW - 60 * DAY })
  // made before confirmation was asked for: real once it did something
  s.user('unasked-idle', { ok: null, must: 0 }); s.user('unasked-active', { ok: null, must: 0 }); s.search('unasked-active')
  const c = await s.read({ DAZL_CHATGPT_TEST_USERS: 'operator', DAZL_GROWTH_TENANT_ID: 'growth' })
  assert.equal(c.accounts, 2)
  assert.equal(c.unconfirmed, 41)
  assert.equal(c.stopped.confirmed, 1)
})

test('test runs and test emails do not count as progress', async () => {
  const s = store()
  s.user('a'); s.user('b')
  s.search('a', 'done', { industry: 'test only' }).end()
  s.mail('b', s.found('b'), { status: 'sent', hash: 'h', sent: NOW, test: 1 })
  const c = await s.read()
  assert.equal(c.reached.searched, 1)
  assert.equal(c.reached.drafted, 0)
})

test('failures are counted by code, and nothing a person wrote is printed', async () => {
  const s = store()
  s.user('a')
  s.search('a', 'failed', { error: 'key_unreadable' }).end(); s.search('a', 'failed', { error: 'Could not reach Secret Co for jane@secret.example' }).end()
  s.search('a', 'failed', { error: 'fixture_customer_alias' }).end()
  const l = s.found('a')
  s.mail('a', l, { hold: 'daily_cap' })
  s.mail('a', s.found('a'), { error: 'fixture_contact_alias' })
  const report = await s.read()
  const text = customerReport(report)
  assert.match(text, /1 {2}key_unreadable/)
  assert.equal(report.failedSearches.get('other'), 2)
  assert.equal(report.heldEmails.get('other'), 1)
  assert.match(text, /1 {2}daily_cap/)
  assert.doesNotMatch(text, /secret|jane|customer-mail|job-|msg-|fixture_.*_alias/i)
})

test('the report follows the waiting list in API-key and subscription modes', async t => {
  const s = store()
  t.after(() => s.raw.close())
  const subscription = {
    HERMES_GATEWAY_URL: 'https://qa-gateway.example.test/api/hermes/analyze',
    DAZL_HERMES_GATEWAY_TOKEN: 'fixture-only',
    DAZL_HERMES_SEARCH: '1',
  }
  const api = { ...subscription, DAZL_MODEL_ACCESS: 'api_key' }
  for (const env of [api, { ...api, DAZL_EARLY_ACCESS_EMAILS: 'fixture@example.test' }]) {
    const restricted = customerReport(await s.read(env))
    assert.match(restricted, /Waiting list: ON for API-key searches/)
    assert.match(restricted, /Next: Owner decision:.*early-access list/)
    assert.doesNotMatch(restricted, /fixture@example\.test|fixture-only/)
  }

  const open = customerReport(await s.read({ ...api, DAZL_EARLY_ACCESS_EMAILS: 'fixture@example.test, * ' }))
  assert.doesNotMatch(open, /Waiting list: ON|Next: Owner decision/)

  const personal = customerReport(await s.read({ ...subscription, DAZL_EARLY_ACCESS_EMAILS: '*' }))
  assert.match(personal, /Waiting list: ON.*listed test accounts/)
  assert.match(personal, /Next: Owner decision:.*API keys/)
})

const page = (o: Partial<Customers>) => customerReport({ days: 30, accounts: 0, unconfirmed: 0, reached: zero(), stopped: zero(), failedSearches: new Map(), heldEmails: new Map(), waitingList: 'open', testListLoaded: true, ...o })
const zero = () => Object.fromEntries(STEPS.map(s => [s, 0])) as Customers['reached']
test('the page ends with one next step, and says when customers cannot search at all', () => {
  assert.match(page({ accounts: 20, stopped: { ...zero(), got_leads: 12, confirmed: 8 } }), /got at least one lead {3}\(12 got no further\) {3}<- most stop here[\s\S]*Next: Find why 12 of 20 customers never connected a mailbox/)
  assert.match(page({ accounts: 20, stopped: { ...zero(), confirmed: 20 }, waitingList: 'subscription' }), /Waiting list: ON[\s\S]*Next: Owner decision/)
  assert.match(page({ accounts: 3, stopped: { ...zero(), confirmed: 3 } }), /Next: Only 3 customers, too few to rank/)
  assert.match(page({}), /Next: No customer yet/)
  assert.match(page({ accounts: 6, stopped: { ...zero(), replied: 6 } }), /Next: Every customer got a reply/)
})

test('a connected mailbox never proves a search', async () => {
  const s = store()
  for (const id of ['mailbox-only', 'mailbox-failed', 'mailbox-leads']) {
    s.user(id)
    s.raw.prepare("INSERT INTO gmail_accounts (tenant_id, email, refresh_ct, status, connected_at) VALUES (?, 'a@secret.example', 'x', 'active', ?)").run(id, NOW)
  }
  s.search('mailbox-failed', 'failed', { error: 'provider_failed' }).end(); s.found('mailbox-leads')
  const c = await s.read()
  assert.deepEqual([c.reached.searched, c.reached.search_finished, c.reached.got_leads, c.reached.mailbox], [2, 1, 1, 3])
  assert.deepEqual([c.stopped.confirmed, c.stopped.searched, c.stopped.mailbox], [1, 1, 1])
})

test('a bounce is not a reply, and a sent email is not one that did not go out', async () => {
  const s = store()
  s.user('a')
  const m = s.mail('a', s.found('a'), { status: 'sent', hash: 'h', sent: NOW, hold: 'daily_cap' })
  s.raw.prepare("INSERT INTO inbound_messages (gmail_id, tenant_id, thread_id, from_email, excerpt, classification, received_at, outreach_message_id) VALUES ('g', 'a', 't', 'b@secret.example', 'no', 'soft_bounce', ?, ?)").run(NOW, m)
  s.mail('a', s.found('a'), { hold: 'warmup_manual', error: 'gmail_reconnect_needed' })
  const c = await s.read()
  assert.equal(c.reached.replied, 0); assert.equal(c.stopped.sent, 1)
  assert.deepEqual([...c.heldEmails], [['gmail_reconnect_needed', 1]], 'the latest error, not the old hold')
})

test('a mailbox saved in either store counts, and a draft the customer skipped is not blamed on its old hold', async () => {
  const connect = (raw: Database.Database, id: string) => raw.prepare("INSERT INTO mailbox_connections (id, tenant_id, provider, created_at, updated_at) VALUES (?, ?, 'outlook', '2026-01-01', '2026-01-01')").run(id, id)
  const app = store(), scan = store()
  for (const s of [app, scan]) { s.user('a'); s.user('b') }
  connect(scan.raw, 'a'); connect(app.raw, 'b')
  scan.mail('a', scan.found('a'), { status: 'skipped', hold: 'warmup_manual' })
  const c = await readCustomers(sqliteDb(app.raw), sqliteDb(scan.raw), { now: NOW, days: 30, env: {} })
  assert.equal(c.reached.mailbox, 2)
  assert.deepEqual([...c.heldEmails], [['skipped', 1]])
})

test('skipping an approved email preserves the approval recorded for that workspace', async t => {
  const s = store()
  t.after(() => s.raw.close())
  s.user('approved'); s.user('draft')
  const approved = s.mail('approved', s.found('approved'), { status: 'approved', hash: 'h' })
  const draft = s.mail('draft', s.found('draft'))
  snapshotSignalContext(s.raw, 'approved', approved, NOW - DAY)
  skip(s.raw, 'approved', approved)
  skip(s.raw, 'draft', draft)
  const c = await s.read()
  assert.equal(c.reached.approved, 1)
  assert.equal(c.stopped.approved, 1)
  assert.equal(c.stopped.drafted, 1)
  assert.equal(c.reached.sent, 0)
})

test('an ordinary user skip is counted even without a stored hold or error', async t => {
  const s = store()
  t.after(() => s.raw.close())
  s.user('customer')
  const draft = s.mail('customer', s.found('customer'))
  skip(s.raw, 'customer', draft)
  assert.deepEqual([...(await s.read()).heldEmails], [['skipped', 1]])
})

test('a teammate who accepted an invitation is not a customer lost', async () => {
  const s = store()
  s.user('founder'); s.user('mate'); s.found('founder')
  s.raw.prepare("INSERT INTO invitations (id, tenant_id, email, role, token_hash, invited_by, created_at, expires_at, accepted_at, accepted_by) VALUES ('i', 'founder', 'mate@customer-mail.com', 'operator', 't', 'founder', ?, ?, ?, 'mate')").run(NOW - DAY, NOW, NOW - DAY)
  const c = await s.read()
  assert.equal(c.accounts, 1); assert.equal(c.stopped.confirmed, 0)
})

test('accepting an invitation preserves progress in a founder’s separate workspace', async t => {
  const s = store()
  t.after(() => s.raw.close())
  const db = sqliteDb(s.raw)
  for (const id of ['host', 'founder', 'teammate']) {
    s.user(id)
    await db.tx(tx => createPersonalWorkspace(tx, id, id))
  }
  s.found('host')
  s.found('founder')
  s.search('founder', 'failed', { error: 'key_unreadable' }).end()
  s.search('teammate', 'done', { industry: 'test only' }).end()

  const host = { tenantId: 'host', actorId: 'host', role: 'owner' as const }
  for (const actorId of ['founder', 'teammate']) {
    const email = `${actorId}@customer-mail.com`
    const invite = await createInvitation(db, host, email, 'operator', NOW - 60)
    assert.equal((await acceptInvitation(db, { actorId, email }, invite.token, NOW)).joined, true)
  }

  const c = await s.read()
  assert.equal(c.accounts, 2, 'the host and the founder count; an unused personal workspace does not add a teammate')
  assert.equal(c.unconfirmed, 0)
  assert.equal(c.reached.got_leads, 2)
  assert.deepEqual([...c.failedSearches], [['key_unreadable', 1]])
})

test('a failed import or test run is not a failed search', async () => {
  const s = store()
  s.user('a')
  s.search('a', 'failed', { error: 'boom', industry: 'test only' }).end()
  const j = s.search('a', 'failed', { error: 'boom' }); j.end()
  s.raw.prepare("UPDATE scan_jobs SET csv_domain = 'import.example' WHERE id = ?").run(j.id)
  assert.equal((await s.read()).failedSearches.size, 0)
})

test('the page warns when the list of own accounts was not loaded', async () => {
  const s = store()
  s.user('real')
  assert.match(customerReport(await s.read()), /Warning: the list of the owner's own accounts was not loaded/)
  assert.match(customerReport(await s.read({ DAZL_CHATGPT_TEST_USERS: 'a,b,c,d' })), /Warning/, 'a list the app rejects is not loaded')
  assert.doesNotMatch(customerReport(await s.read({ DAZL_CHATGPT_TEST_USERS: 'operator' })), /Warning/)
})

test('a store that cannot be read fails, never an empty report', async () => {
  for (const table of ['inbound_messages', 'invitations']) {
    const s = store()
    s.user('a')
    s.raw.exec(`DROP TABLE ${table}`)
    await assert.rejects(s.read(), table)
  }
})

test('npm run why:customers reads the store that exists and changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'why-customers-'))
  try {
    const path = join(dir, 'dazl.db')
    const run = (args: string[], db = path) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/why-customers.mts', ...args], { encoding: 'utf8', env: { ...process.env, DB_PATH: db, DATABASE_URL: '' } })
    // a wrong path must not become an empty store that reads as "no customers"
    const missing = run([])
    assert.equal(missing.status, 1); assert.equal(missing.stdout, ''); assert.equal(existsSync(path), false)
    assert.equal(run([], '').status, 1)
    writeFileSync(join(dir, 'not-a-store'), 'x'.repeat(200))
    assert.equal(run([], join(dir, 'not-a-store')).status, 1)

    const raw = new Database(path); migrateAllSqlite(raw)
    raw.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt, created_at, email_verified_at) VALUES ('u', 'u@customer-mail.com', 'n', 'b', 'x', 'y', ?, 1)").run(Math.floor(Date.now() / 1000) - 60)
    raw.close()
    const before = readFileSync(path)
    const ok = run([])
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /Signed up and confirmed or active: 1 /)
    assert.ok(before.equals(readFileSync(path)), 'the store is unchanged')
    assert.equal(run(['--days', '0']).status, 2)
    assert.equal(run(['--days', 'x']).status, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
