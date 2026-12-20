// The real POST /api/scan handler for a keyless account on dazl's free trial (test/trial-attempts-route.test.ts):
// three admitted trial scans per account that can cost dazl money, paid failures and cancellations included. Each scan
// is then made to end as the runner would leave it (failed after a paid step: spend reserved, attempt settled) and the
// fourth request is refused - by the free-scans count and, independently, by admission under its lock. A scan that
// failed before any cost gives its slot back. In-memory SQLite, every migration; network fenced; runner never started.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../../lib/db/client.ts'
import { admitTrialScan, settleTrialReservation, trialRefusal } from '../../lib/billing/trial-budget.ts'
import { ipHash, trialStatus, TRIAL_SCANS_PER_IP_PER_DAY } from '../../lib/scan/trial.ts'
import { PLAN_LIMITS, savePlan } from '../../lib/plans.ts'
import { GET as usage } from '../../app/api/usage/route.ts'
import { usageLine } from '../../lib/plan-usage-copy.ts'
import { startRefusal } from '../../lib/scan/start-refusal.ts'
import { trialRefusalNotice } from '../../lib/trial-copy.ts'
import { POST } from '../../app/api/scan/route.ts'

Object.assign(process.env, { DAZL_TRIAL_ANTHROPIC_KEY: '«redacted:sk-…»', DAZL_TRIAL_SCAN_RESERVE_USD: '0.30', DAZL_TRIAL_ACCOUNT_TOTAL_USD: '1',
  DAZL_TRIAL_GLOBAL_DAILY_USD: '10', TINYFISH_API_KEY: 'tf-fixture', DAZL_TRIAL_TINYFISH_SEARCH_USD: '0.01', DAZL_TRIAL_TINYFISH_FETCH_USD: '0.01' })
globalThis.fetch = (async (u: unknown) => { throw new Error(`network fenced: ${String(u)}`) }) as typeof fetch
const Q = 'Independent dental practices hiring a receptionist in New York'
let n = 0
function account(email: string) {
  const db = new Database(':memory:'); migrateAllSqlite(db); setScanDb(db)
  const id = `trial${++n}`.padEnd(32, '0')
  db.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'Acme', 'x', 'y')").run(id, email)
  db.prepare("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)").run(`sub-${id}`, id)
  db.prepare("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, 'Acme', 'personal', ?, 1)").run(id, id) // as sign-in creates it
  setUser({ id, business_name: 'Acme', email } as never)
  return { db, id }
}
const post = (ip: string) => POST(new NextRequest('http://localhost/api/scan', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', 'x-forwarded-for': ip }, body: JSON.stringify({ query: Q, offer: 'Appointment booking software' }) }))
// how the runner leaves a trial scan that ended: its attempt ran, reserved `spent` on paid steps, ended, and settled
// A finished search saves a lead here unless `leads` says otherwise: one that saved none is given back once per account (#1910),
// which has its own test below; every other test in this file is about searches that count.
const end = async (db: Database.Database, job: string, status: 'failed' | 'done', error: string | null, spent: number, leads = status === 'done' ? 1 : 0) => {
  db.prepare("UPDATE scan_jobs SET status = 'running', attempts = 1 WHERE id = ? AND status = 'pending'").run(job) // claimed
  for (let i = 0; i < leads; i++) db.prepare("INSERT INTO leads (id, scan_job_id, company, signal, source_url) VALUES (?, ?, 'Fixture', 's', 'https://example.test/s')").run(`${job}-l${i}`, job)
  db.prepare('UPDATE scan_jobs SET status = ?, error = ?, spend_reserved_usd = ?, finished_at = 1 WHERE id = ?').run(status, error, spent, job)
  await settleTrialReservation(sqliteDb(db), job, 1)
}
const start = async (ip: string) => { const r = await post(ip); const b = await r.json() as { job_id?: string; error?: string; reason?: string }; return { status: r.status, ...b } }

// Owner rule 2026-12-12 (edd8ed62): a search that FAILED is never charged, so a settled paid failure gives its attempt back. Three
// such failures in a row are still not an unlimited loop: the fourth is refused for the day by the in-a-row limit (dazl-qa#48),
// with nothing used. Three FINISHED searches use the three attempts and the fourth is refused by the account's own count.
test('three paid trial failures use no attempts but the fourth in a row is refused for the day; three finished scans use the three attempts', async () => {
  const { db, id } = account('pat@gmail.com')
  for (let i = 0; i < 3; i++) {
    const r = await start(`10.0.0.${i + 1}`)
    assert.equal(r.status, 202, JSON.stringify(r))
    assert.equal((db.prepare('SELECT funded_by FROM scan_jobs WHERE id = ?').get(r.job_id) as { funded_by: string }).funded_by, 'trial')
    // each fails after a paid step (a provider error after its first model call): $0.02 reserved
    await end(db, r.job_id!, 'failed', 'provider_error', 0.02)
  }
  assert.equal(trialStatus(db, id, '10.0.0.9').remaining, 3, 'failed searches are not used ones')
  const fourth = await start('10.0.0.9')
  assert.deepEqual([fourth.status, fourth.error, fourth.reason], [402, 'trial_unavailable', 'released_attempts_cap'], JSON.stringify(fourth))
  assert.deepEqual(await admitTrialScan(sqliteDb(db), { id, email: 'pat@gmail.com' }), { ok: false, reason: 'released_attempts_cap' })
  assert.equal((db.prepare("SELECT count(*) AS n FROM scan_jobs WHERE user_id = ?").get(id) as { n: number }).n, 3, 'no fourth scan queued')

  const done = account('pat2@gmail.com')
  for (let i = 0; i < 3; i++) {
    const r = await start(`10.0.2.${i + 1}`)
    assert.equal(r.status, 202, JSON.stringify(r))
    await end(done.db, r.job_id!, 'done', null, 0.02)
  }
  // only $0.06 of the $1 account total is spent: it is the attempts, not the money, that run out
  const last = await start('10.0.2.9')
  assert.equal(last.status, 402, JSON.stringify(last))
  assert.equal(last.error, 'trial_exhausted')
  assert.equal(last.reason, 'account_cap', 'the account\'s own count, which nothing resets')
  assert.equal(trialStatus(done.db, done.id, '10.0.2.9').remaining, 0)
  // admission refuses on its own too (the count it keeps under its lock), however the first check is reached
  assert.deepEqual(await admitTrialScan(sqliteDb(done.db), { id: done.id, email: 'pat2@gmail.com' }), { ok: false, reason: 'attempts_cap' })
  assert.equal((done.db.prepare("SELECT count(*) AS n FROM scan_jobs WHERE user_id = ?").get(done.id) as { n: number }).n, 3, 'no fourth scan queued')
})

test('a cancelled trial scan that reserved nothing still uses its attempt; a scan that failed before any cost gives it back', async () => {
  const { db, id } = account('sam@gmail.com')
  const a = await start('10.0.1.1'); await end(db, a.job_id!, 'failed', 'cancelled', 0)          // cancelled: kept
  const b = await start('10.0.1.2'); await end(db, b.job_id!, 'done', null, 0.01)                 // finished: kept
  const c = await start('10.0.1.3'); await end(db, c.job_id!, 'failed', 'trial_unavailable', 0) // failed before any cost: released
  assert.equal(trialStatus(db, id, '10.0.1.4').remaining, 1)
  const d = await start('10.0.1.4')
  assert.equal(d.status, 202, 'the released attempt is usable again')
  // d is running (not ended): it holds the third attempt
  const e = await start('10.0.1.5')
  assert.ok(e.status === 402 || e.status === 409, JSON.stringify(e)) // 409 while d is active; never a fourth paid attempt
  await end(db, d.job_id!, 'done', null, 0.05)
  const f = await start('10.0.1.6')
  assert.equal(f.status, 402, JSON.stringify(f))
  assert.deepEqual(await admitTrialScan(sqliteDb(db), { id, email: 'sam@gmail.com' }), { ok: false, reason: 'attempts_cap' })
})

// #1910 through the real route: the first finished search that saved no lead is given back, so the account still gets three that
// count; a second empty one is not given back, and the request after the third counted search is refused by the account's count.
test('#1910 a finished search with no lead saved is given back once: a fourth POST /api/scan starts, the fifth is refused', async () => {
  const { db, id } = account('lee@gmail.com')
  const empty = await start('10.0.5.1')
  assert.equal(empty.status, 202, JSON.stringify(empty))
  await end(db, empty.job_id!, 'done', null, 0.02, 0)
  assert.equal(trialStatus(db, id, '10.0.5.9').remaining, 3, 'the empty search was not counted')
  const second = await start('10.0.5.2')
  assert.equal(second.status, 202, JSON.stringify(second))
  await end(db, second.job_id!, 'done', null, 0.02, 0)
  assert.equal(trialStatus(db, id, '10.0.5.9').remaining, 2, 'a second empty search is counted: once per account')
  for (let i = 0; i < 2; i++) {
    const r = await start(`10.0.5.${i + 3}`)
    assert.equal(r.status, 202, JSON.stringify(r))
    await end(db, r.job_id!, 'done', null, 0.02)
  }
  assert.equal(trialStatus(db, id, '10.0.5.9').remaining, 0)
  const fifth = await start('10.0.5.9')
  assert.deepEqual([fifth.status, fifth.error, fifth.reason], [402, 'trial_exhausted', 'account_cap'], JSON.stringify(fifth))
  assert.deepEqual(await admitTrialScan(sqliteDb(db), { id, email: 'lee@gmail.com' }), { ok: false, reason: 'attempts_cap' })
  assert.equal((db.prepare('SELECT count(*) AS n FROM scan_jobs WHERE user_id = ?').get(id) as { n: number }).n, 4, 'no fifth scan queued')
})

// #1053 (Hermes-PC review): three scans that stopped after an interruption give their free scans back on the REAL route path: the estimate's refusal, the
// route's first check (trialStatus) and the usage counter all agree, so a fourth request starts instead of being refused after the screen offered it.
test('three settled interruptions: the fourth POST /api/scan starts (202), the counter shows 3 left, the first check and admission agree', async () => {
  const { db, id } = account('quinn@gmail.com')
  for (let i = 0; i < 3; i++) {
    const r = await start(`10.0.3.${i + 1}`)
    assert.equal(r.status, 202, JSON.stringify(r))
    await end(db, r.job_id!, 'failed', 'accounting_uncertain', 0.03)   // the runner's own ending for "Stopped after an interruption", settled
  }
  assert.equal(trialStatus(db, id, '10.0.3.9').remaining, 3, 'usage counter: nothing used')
  assert.deepEqual(await trialRefusal(sqliteDb(db), { id, email: 'quinn@gmail.com' }), null, 'admission would admit')
  const fourth = await start('10.0.3.9')
  assert.equal(fourth.status, 202, `the route must not refuse what the screen offered: ${JSON.stringify(fourth)}`)
})
// Owner rule 2026-12-12 (edd8ed62): paid failures are given back like interruptions, but unlike interruptions they count toward
// the in-a-row limit, so the fourth is refused for the day with nothing used.
test('a paid failure after the same three gives the attempts back but the fourth in a row is refused (control for the interruption rule)', async () => {
  const { db, id } = account('rowan@gmail.com')
  for (let i = 0; i < 3; i++) { const r = await start(`10.0.4.${i + 1}`); await end(db, r.job_id!, 'failed', 'provider_error', 0.03) }
  assert.equal(trialStatus(db, id, '10.0.4.9').remaining, 3)
  const fourth = await start('10.0.4.9')
  assert.deepEqual([fourth.status, fourth.reason], [402, 'released_attempts_cap'], JSON.stringify(fourth))
})

// #409 port (the hold on stale #444): the scan trial's principal is the workspace founder's own account, read on the
// server, never the session's email; another member and a team workspace have none. Synthetic accounts; no job runs.
test('scan trial principal: founder only, its stored address decides; members and team workspaces are refused', async () => {
  const db = new Database(':memory:'); migrateAllSqlite(db); setScanDb(db)
  const acct = (id: string, email: string, personal = true) => {
    db.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'Acme', 'x', 'y')").run(id, email)
    db.prepare("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)").run(`sub-${id}`, id)
    if (personal) db.prepare("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, 'Acme', 'personal', ?, 1)").run(id, id)
    return id
  }
  const PRIOR = acct('p'.repeat(32), 'b@corp.example'), OWNER = acct('o'.repeat(32), 'a@corp.example'), FREE = acct('f'.repeat(32), 'solo@gmail.com')
  const INVITED = acct('i'.repeat(32), 'invited@gmail.com'), TEAM = 't'.repeat(32), NOROW = acct('n'.repeat(32), 'norow@gmail.com', false)
  db.prepare("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, 'Team', 'team', ?, 1)").run(TEAM, FREE)
  // dazl-qa#1: a domain is held to one trial on evidence that it is one company's: here both accounts saved the company's website
  for (const id of [PRIOR, OWNER]) db.prepare('UPDATE users SET website = ? WHERE id = ?').run('https://corp.example', id)
  assert.equal((await admitTrialScan(sqliteDb(db), { id: PRIOR, email: 'b@corp.example' })).ok, true, 'fixture: corp.example already used a trial')
  const jobs = () => (db.prepare('SELECT count(*) AS n FROM scan_jobs').get() as { n: number }).n
  const cases: [string, Parameters<typeof setUser>[0], number, string, string | undefined][] = [
    ['same-domain founder', { id: OWNER, business_name: 'Acme', email: 'a@corp.example' }, 402, 'trial_unavailable', 'domain_used'],
    // getSessionUser reads id and email from one users row, so this session cannot occur today; it pins that admission
    // never reads the session's email
    ['founder whose session claims another address', { id: OWNER, business_name: 'Acme', email: 'a-alias@gmail.com' }, 402, 'trial_unavailable', 'domain_used'],
    ['invited member with a free address', { id: OWNER, actorId: INVITED, role: 'operator', business_name: 'Acme', email: 'invited@gmail.com' }, 400, 'no_api_key', undefined],
    ['member in an eligible workspace', { id: FREE, actorId: INVITED, role: 'operator', business_name: 'Solo', email: 'invited@gmail.com' }, 400, 'no_api_key', undefined],
    ['team workspace', { id: TEAM, actorId: FREE, role: 'owner', business_name: 'Team', email: 'solo@gmail.com' }, 400, 'no_api_key', undefined],
    // a keyless account whose personal workspace row is missing has no trial principal: refused, fails closed
    ['keyless account without its personal workspace row', { id: NOROW, business_name: 'X', email: 'norow@gmail.com' }, 400, 'no_api_key', undefined],
  ]
  for (const [name, u, status, error, reason] of cases) {
    setUser(u as never)
    const r = await start('10.9.0.1')
    assert.deepEqual([r.status, r.error, r.reason], [status, error, reason], name)
  }
  assert.equal(jobs(), 0, 'nothing queued on a refused trial')
  // positive control: the eligible founder, acting itself
  setUser({ id: FREE, business_name: 'Solo', email: 'solo@gmail.com' } as never)
  const ok = await start('10.9.0.2')
  assert.equal(ok.status, 202, JSON.stringify(ok))
  assert.equal(jobs(), 1)
})

// #1579: the operator's acceptance account (DAZL_TRIAL_QA_EXEMPT) through the real route. Each state refuses the account while it is
// not listed (unset, or only a +tag variant listed) and starts its scan once it is, with the reservation written as for any scan.
test('#1579 a listed account starts a scan past its attempts, its network\'s daily scans and the monthly quota; unlisted, each is refused as before', async () => {
  const listed = async (v: string, ip: string) => {
    process.env.DAZL_TRIAL_QA_EXEMPT = v
    try { return await start(ip) } finally { delete process.env.DAZL_TRIAL_QA_EXEMPT }
  }
  const reserved = (db: Database.Database, job: string) => (db.prepare('SELECT count(*) AS n FROM trial_reservations WHERE job_id = ?').get(job) as { n: number }).n
  // the three attempts used (finished searches: a failed one is never charged, edd8ed62)
  const a = account('quest@tester.example')
  for (let i = 0; i < 3; i++) { const r = await start(`10.5.0.${i + 1}`); assert.equal(r.status, 202, JSON.stringify(r)); await end(a.db, r.job_id!, 'done', null, 0.02) }
  assert.deepEqual([(await start('10.5.0.9')).error, (await listed('quest+two@tester.example', '10.5.0.9')).error], ['trial_exhausted', 'trial_exhausted'])
  const fourth = await listed(' Quest@Tester.example ,*@tester.example', '10.5.0.9')
  assert.equal(fourth.status, 202, JSON.stringify(fourth))
  assert.equal((a.db.prepare('SELECT funded_by FROM scan_jobs WHERE id = ?').get(fourth.job_id) as { funded_by: string }).funded_by, 'trial')
  assert.equal(reserved(a.db, fourth.job_id!), 1, 'reserved in the ledger like any free scan')
  // the network at its nine free scans today
  const b = account('pat@netcap.example')
  for (let i = 0; i < TRIAL_SCANS_PER_IP_PER_DAY; i++) b.db.prepare('INSERT INTO trial_scans (tenant_id, job_id, ip_hash) VALUES (?, ?, ?)').run('someone-else', `none${i}`, ipHash('10.6.0.1'))
  const capped = await start('10.6.0.1')
  // GetFoolish/dazl-qa#2: the network's limit resets tomorrow, so it is named as itself, never as the account's searches being used up
  assert.deepEqual([capped.status, capped.error, capped.reason], [402, 'trial_unavailable', 'ip_throttle'])
  const open = await listed('pat@netcap.example', '10.6.0.1')
  assert.equal(open.status, 202, JSON.stringify(open))
  assert.equal(reserved(b.db, open.job_id!), 1)
  // the free plan's monthly scans used
  const c = account('robin@quota.example')
  const now = Math.floor(Date.now() / 1000), limit = PLAN_LIMITS.free.scansPerMonth!
  for (let i = 0; i < limit; i++) c.db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status, created_at) VALUES (?, ?, 'b', 'i', 'l', 'done', ?)").run(`month${i}`, c.id, now)
  const full = await start('10.7.0.1')
  assert.deepEqual([full.status, full.error], [402, 'quota_exceeded'])
  const lifted = await listed('robin@quota.example', '10.7.0.1')
  assert.equal(lifted.status, 202, JSON.stringify(lifted))
  assert.equal(reserved(c.db, lifted.job_id!), 1)
})

// Real route writer, shared store and shared network: exempt QA traffic must not throttle an unrelated account.
const sharedAccount = (db: Database.Database, email: string) => {
  const id = `shared${++n}`.padEnd(32, '0')
  db.prepare("INSERT INTO users (id, email, name, business_name, password_hash, salt) VALUES (?, ?, 'n', 'Acme', 'x', 'y')").run(id, email)
  db.prepare("INSERT INTO oauth_identities (provider, subject, user_id) VALUES ('google', ?, ?)").run(`sub-${id}`, id)
  db.prepare("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES (?, 'Acme', 'personal', ?, 1)").run(id, id)
  setUser({ id, business_name: 'Acme', email } as never)
  return id
}

test('#1579 exempt scans do not exhaust another account on the same network; account records and reservations remain', async () => {
  const { db, id } = account('quest@tester.example')
  const ip = '198.51.100.61'
  process.env.DAZL_TRIAL_QA_EXEMPT = ' Quest@Tester.example '
  try {
    for (let i = 0; i < TRIAL_SCANS_PER_IP_PER_DAY; i++) {
      const r = await start(ip)
      assert.equal(r.status, 202, JSON.stringify(r))
      await end(db, r.job_id!, 'failed', 'provider_error', 0.02)
    }
    const fresh = sharedAccount(db, 'new@ordinary.example')
    const r = await start(ip)
    assert.equal(r.status, 202, `QA scans must not throttle a different account on the shared network: ${JSON.stringify(r)}`)
    assert.equal((db.prepare('SELECT count(*) AS n FROM trial_scans WHERE tenant_id = ?').get(id) as { n: number }).n, TRIAL_SCANS_PER_IP_PER_DAY)
    assert.equal((db.prepare('SELECT count(*) AS n FROM trial_reservations WHERE tenant_id = ?').get(id) as { n: number }).n, TRIAL_SCANS_PER_IP_PER_DAY)
    assert.equal((db.prepare('SELECT count(*) AS n FROM trial_scans WHERE ip_hash = ?').get(ipHash(ip)) as { n: number }).n, 1, 'only the ordinary scan consumes the network allowance')
    assert.equal((db.prepare('SELECT count(*) AS n FROM trial_scans WHERE tenant_id = ? AND ip_hash = ?').get(fresh, ipHash(ip)) as { n: number }).n, 1)
  } finally { delete process.env.DAZL_TRIAL_QA_EXEMPT }
})

test('#1579 ordinary scans still throttle the shared network when exemption is unset, unlisted, or a plus alias', async () => {
  for (const listed of ['', 'somebody@else.example', 'person@account.example']) {
    const { db } = account('person+alias@account.example')
    const ip = '198.51.100.62'
    process.env.DAZL_TRIAL_QA_EXEMPT = listed
    try {
      for (let i = 0; i < TRIAL_SCANS_PER_IP_PER_DAY; i++) {
        if (i > 0) sharedAccount(db, `person@ordinary-${i}.example`)
        const r = await start(ip)
        assert.equal(r.status, 202, JSON.stringify(r))
        await end(db, r.job_id!, 'failed', 'provider_error', 0.02)
      }
      sharedAccount(db, 'new@ordinary-fresh.example')
      const r = await start(ip)
      assert.deepEqual([r.status, r.error, r.reason], [402, 'trial_unavailable', 'ip_throttle'], `ordinary network ceiling remains for list ${listed}`)
      assert.equal((db.prepare('SELECT count(*) AS n FROM trial_scans WHERE ip_hash = ?').get(ipHash(ip)) as { n: number }).n, TRIAL_SCANS_PER_IP_PER_DAY)
    } finally { delete process.env.DAZL_TRIAL_QA_EXEMPT }
  }
})
test('listed QA principal can run the requested twelve-search pass; ordinary workspace hourly limit is unchanged',async()=>{
 const {db,id}=account('qa-hourly@fixture.example');const old=process.env.DAZL_TRIAL_QA_EXEMPT,oldHourly=process.env.DAZL_SCAN_HOURLY_QA_EXEMPT;process.env.DAZL_TRIAL_QA_EXEMPT='qa-hourly@fixture.example';process.env.DAZL_SCAN_HOURLY_QA_EXEMPT='qa-hourly@fixture.example'
 try{
  for(let i=0;i<12;i++){const r=await start('192.0.2.90');assert.equal(r.status,202,JSON.stringify({iteration:i,...r}));await end(db,r.job_id!,'done',null,0.01)}
  assert.equal((db.prepare('SELECT count(*) AS n FROM scan_jobs WHERE user_id = ?').get(id) as {n:number}).n,12)
  const ordinary='hourly-ordinary'.padEnd(32,'0');db.prepare("INSERT INTO users (id,email,name,business_name,password_hash,salt) VALUES (?, 'ordinary-hourly@gmail.com', 'n','Acme','x','y')").run(ordinary)
  db.prepare("INSERT INTO oauth_identities(provider,subject,user_id) VALUES('google',?,?)").run('sub-'+ordinary,ordinary)
  db.prepare("INSERT INTO organizations(id,name,kind,created_by,created_at) VALUES(?,'Acme','personal',?,1)").run(ordinary,ordinary)
  setUser({id:ordinary,business_name:'Acme',email:'ordinary-hourly@gmail.com'} as never)
  assert.equal((await start('192.0.2.90')).status,202,'QA traffic must not consume the ordinary workspace allowance')
  for(let i=0;i<9;i++)assert.equal((await start('192.0.2.90')).status,409)
  const refused=await start('192.0.2.90');assert.equal(refused.status,429);assert.equal(refused.error,'Too many scans. Try again later.')
 }finally{if(old===undefined)delete process.env.DAZL_TRIAL_QA_EXEMPT;else process.env.DAZL_TRIAL_QA_EXEMPT=old;if(oldHourly===undefined)delete process.env.DAZL_SCAN_HOURLY_QA_EXEMPT;else process.env.DAZL_SCAN_HOURLY_QA_EXEMPT=oldHourly}
})

test('trial QA listing alone does not lift the hourly limit when the dedicated hourly list names someone else',async()=>{
 const {db}=account('qa-hourly-scope@fixture.example');const old=process.env.DAZL_TRIAL_QA_EXEMPT,oldHourly=process.env.DAZL_SCAN_HOURLY_QA_EXEMPT
 process.env.DAZL_TRIAL_QA_EXEMPT='qa-hourly-scope@fixture.example';process.env.DAZL_SCAN_HOURLY_QA_EXEMPT='another@fixture.example'
 try{for(let i=0;i<10;i++){const r=await start('192.0.2.91');assert.equal(r.status,202);await end(db,r.job_id!,'done',null,0.01)}assert.equal((await start('192.0.2.91')).status,429)}
 finally{if(old===undefined)delete process.env.DAZL_TRIAL_QA_EXEMPT;else process.env.DAZL_TRIAL_QA_EXEMPT=old;if(oldHourly===undefined)delete process.env.DAZL_SCAN_HOURLY_QA_EXEMPT;else process.env.DAZL_SCAN_HOURLY_QA_EXEMPT=oldHourly}
})

// The subscription changes the monthly counter only. Exercise both real handlers with no saved provider.
for (const google of [true, false]) {
  test('Pro after free searches without a provider, ' + (google ? 'Google' : 'password'), async t => {
    const { db, id } = account('pro@example.test')
    t.after(() => db.close())
    db.prepare('UPDATE users SET email_verified_at=1 WHERE id=?').run(id)
    if (!google) db.prepare('DELETE FROM oauth_identities WHERE user_id=?').run(id)
    const count = google ? 3 : 1
    for (let i = 0; i < count; i++) {
      const scan = await start('192.0.2.' + (i + 1))
      assert.equal(scan.status, 202)
      await end(db, scan.job_id!, 'done', null, 0.02)
    }
    const reason = google ? 'account_cap' : 'google_required'
    assert.equal((await start('192.0.2.4')).reason, reason)
    await savePlan(sqliteDb(db), id, 'pro')
    db.prepare("UPDATE tenant_plans SET subscription_status='active' WHERE tenant_id=?").run(id)
    const u = await (await usage(new NextRequest('http://localhost/api/usage'))).json()
    assert.deepEqual([u.plan, u.billing_status, u.has_key, u.scan_limit, u.trial.blocked], ['pro', 'active', false, null, reason])
    const blocked = await start('192.0.2.5')
    assert.deepEqual([blocked.status, blocked.reason], [402, reason])
    assert.equal((db.prepare('SELECT count(*) AS n FROM scan_jobs').get() as { n: number }).n, count)
    assert.doesNotMatch(usageLine({ ...u, trial: null }), /unlimited/i)
    const refusal = startRefusal(blocked.status, blocked, true)
    if (google) {
      assert.ok(refusal.notice === 'text')
      assert.match(refusal.text, /does not add free searches/)
      assert.deepEqual(refusal.action, { label: 'Contact support', href: '/contact' })
    } else {
      assert.equal(refusal.notice, 'trial')
      const notice = trialRefusalNotice(refusal.reason, '/app/leads', { verified: true, google: false }, true)
      assert.equal(notice.actions[0]?.kind, 'link_google')
    }
  })
}
