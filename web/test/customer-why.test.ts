// `npm run why:customers` (lib/evals/customer-why.ts, scripts/why-customers.mts): how far customers get, on a real SQLite store with
// invented rows. Test accounts and unconfirmed addresses must never read as customers lost, and nothing private may be printed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { customerReport, readCustomers, STEPS, type Customers } from '../lib/evals/customer-why.ts'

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
  const l = s.found('a')
  s.mail('a', l, { hold: 'daily_cap' })
  const text = customerReport(await s.read())
  assert.match(text, /1 {2}key_unreadable/)
  assert.match(text, /1 {2}other/)
  assert.match(text, /1 {2}daily_cap/)
  assert.doesNotMatch(text, /secret|jane|customer-mail|job-|msg-/i)
})

const page = (o: Partial<Customers>) => customerReport({ days: 30, accounts: 0, unconfirmed: 0, reached: zero(), stopped: zero(), failedSearches: new Map(), heldEmails: new Map(), waitingList: false, ...o })
const zero = () => Object.fromEntries(STEPS.map(s => [s, 0])) as Customers['reached']
test('the page ends with one next step, and says when customers cannot search at all', () => {
  assert.match(page({ accounts: 20, stopped: { ...zero(), got_leads: 12, confirmed: 8 } }), /got at least one lead {3}\(12 got no further\) {3}<- most stop here[\s\S]*Next: Find why 12 of 20 customers never connected a mailbox/)
  assert.match(page({ accounts: 20, stopped: { ...zero(), confirmed: 20 }, waitingList: true }), /Waiting list: ON[\s\S]*Next: Owner decision/)
  assert.match(page({ accounts: 3, stopped: { ...zero(), confirmed: 3 } }), /Next: Only 3 customers, too few to rank/)
  assert.match(page({}), /Next: No customer yet/)
  assert.match(page({ accounts: 6, stopped: { ...zero(), replied: 6 } }), /Next: Every customer got a reply/)
})

test('a store that cannot be read fails, never an empty report', async () => {
  const s = store()
  s.user('a')
  s.raw.exec('DROP TABLE inbound_messages')
  await assert.rejects(s.read())
})

test('npm run why:customers reads the store and changes nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'why-customers-'))
  try {
    const run = (args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', 'scripts/why-customers.mts', ...args], { encoding: 'utf8', env: { ...process.env, DB_PATH: join(dir, 'dazl.db'), DATABASE_URL: '' } })
    const ok = run([])
    assert.equal(ok.status, 0, ok.stderr)
    assert.match(ok.stdout, /Next: No customer yet/)
    assert.equal(run(['--days', '0']).status, 2)
    assert.equal(run(['--days', 'x']).status, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
