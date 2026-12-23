// #1090: a workspace whose scheduled work has stalled is told (a notice in the app, one email a day) and so is the
// operator (counts and hashed workspace ids only). One test per condition, plus the daily repeat, the clearing, the
// two-workspace isolation and what the operator message may carry.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { SCAN_STUCK_AFTER_S } from '../lib/ops/stalls.ts'
import { sendWorkspaceStallAlerts, workspaceStallReasons, WORKSPACE_STALL_COPY } from '../lib/ops/workspace-stalls.ts'

const HOUR = 3600
const DAY = 24 * HOUR
const NOW = 1900000000
const ENV = { OPS_ALERT_WEBHOOK_URL: 'https://alerts.example.test/hook', SEQUENCES_ENABLED: '1', AUTOPILOT_AVAILABLE: '1', AUTOPILOT_ENABLED: '1' }
const hashOf = (tenant: string) => createHash('sha256').update(tenant).digest('hex').slice(0, 12)

function fixture(env: Record<string, string | undefined> = ENV) {
  const raw = new Database(':memory:')
  migrateAllSqlite(raw)
  const db = sqliteDb(raw)
  const alerts: { text: string; type: string; counts: Record<string, number>; workspaces: { tenant_hash: string; reasons: string[] }[] }[] = []
  const posted: string[] = []
  const fetchImpl: typeof fetch = async (url, init) => {
    posted.push(String(url))
    alerts.push(JSON.parse(String(init?.body)))
    return new Response(null, { status: 204 })
  }
  const account = (id: string, verified = true) => raw.prepare(
    'INSERT INTO users (id,email,password_hash,salt,email_verified_at) VALUES (?,?,?,?,?)',
  ).run(id, `${id}@accounts.example.test`, 'hash', 'salt', verified ? NOW : null)
  const progress = (tenant: string, kind: string, outcome: string, success: number | null, hold: string | null = null) =>
    raw.prepare(`INSERT INTO scheduler_progress (tenant_id,kind,last_attempt_at,last_success_at,last_outcome,last_hold)
      VALUES (?,?,?,?,?,?) ON CONFLICT (tenant_id,kind) DO UPDATE SET last_success_at=excluded.last_success_at,
      last_outcome=excluded.last_outcome,last_hold=excluded.last_hold`).run(tenant, kind, NOW, success, outcome, hold)
  const run = (now: number) => sendWorkspaceStallAlerts(db, { now, env, fetchImpl })
  const reasons = (id: string, now: number) => workspaceStallReasons(db, id, now, env)
  const mails = () => raw.prepare('SELECT to_email, subject, body FROM system_mail_outbox ORDER BY to_email, created_at').all() as { to_email: string; subject: string; body: string }[]
  return { raw, db, account, progress, alerts, posted, run, reasons, mails }
}

test('#1090 a mailbox that needs reconnecting alerts after an hour, once a day, and stops when it is reconnected', async () => {
  const { raw, account, alerts, run, reasons, mails } = fixture()
  try {
    const tenant = 'mailbox-owner'
    account(tenant)
    account('another-workspace')
    raw.prepare("INSERT INTO gmail_accounts(tenant_id,email,refresh_ct,status) VALUES(?, 'sender@example.test', 'ct', 'needs_reconnect')").run(tenant)
    // first seen now: nothing for an hour
    assert.deepEqual(await run(NOW), { mail: 0, operator: 0 })
    assert.deepEqual(await reasons(tenant, NOW + HOUR - 1), [])
    // two scheduler instances on the same tick: one mail, one operator line
    await Promise.all([run(NOW + HOUR), run(NOW + HOUR)])
    assert.deepEqual(await reasons(tenant, NOW + HOUR), ['gmail_reconnect'])
    assert.deepEqual(await reasons('another-workspace', NOW + HOUR), [])
    assert.deepEqual(mails().map(m => m.to_email), ['mailbox-owner@accounts.example.test'])
    assert.match(mails()[0].body, /Gmail needs reconnecting/)
    assert.match(mails()[0].body, /https:\/\/dazl\.ai\/app\/connect-gmail/)
    assert.equal(alerts.length, 1)
    assert.deepEqual(alerts[0].workspaces, [{ tenant_hash: hashOf(tenant), reasons: ['gmail_reconnect'] }])
    assert.deepEqual(alerts[0].counts, { gmail_reconnect: 1 })
    // at most once a day while it lasts
    assert.deepEqual(await run(NOW + HOUR + 15 * 60), { mail: 0, operator: 0 })
    assert.deepEqual(await run(NOW + HOUR + DAY - 1), { mail: 0, operator: 0 })
    assert.deepEqual(await run(NOW + HOUR + DAY), { mail: 1, operator: 1 })
    // reconnected: the notice and both alerts stop on the next tick
    raw.prepare("UPDATE gmail_accounts SET status='active' WHERE tenant_id=?").run(tenant)
    assert.deepEqual(await reasons(tenant, NOW + HOUR + DAY + 1), [])
    assert.deepEqual(await run(NOW + HOUR + 3 * DAY), { mail: 0, operator: 0 })
    assert.equal(mails().length, 2)
    // it breaks again later: the hour starts over, it does not alert on the old observation
    raw.prepare("UPDATE gmail_accounts SET status='needs_reconnect' WHERE tenant_id=?").run(tenant)
    assert.deepEqual(await run(NOW + 4 * DAY), { mail: 0, operator: 0 })
    assert.deepEqual(await run(NOW + 4 * DAY + HOUR), { mail: 1, operator: 1 })
  } finally { raw.close() }
})

test('#1090 autopilot on with first touches held for a day alerts; newer work or switching it off does not', async () => {
  const { raw, account, progress, run, reasons } = fixture()
  try {
    for (const id of ['held', 'moving', 'off']) { account(id); progress(id, 'reply_sync', 'success', NOW) }
    raw.exec(`
      INSERT INTO autopilot_settings(tenant_id,enabled) VALUES ('held',1), ('moving',1), ('off',0);
      INSERT INTO autopilot_work(message_id,tenant_id,lead_id,reason,authority,created_at) VALUES
        ('m1','held','l','consent_required','{}',${NOW - DAY}),
        ('m2','moving','l','consent_required','{}',${NOW - DAY}), ('m3','moving','l2','consent_required','{}',${NOW - HOUR}),
        ('m4','off','l','consent_required','{}',${NOW - DAY});
    `)
    assert.deepEqual(await reasons('held', NOW - 1), [])
    assert.deepEqual(await reasons('held', NOW), ['send_held'])
    assert.deepEqual(await reasons('moving', NOW), [])
    assert.deepEqual(await reasons('off', NOW), [])
    assert.deepEqual(await run(NOW), { mail: 1, operator: 1 })
    raw.exec("DELETE FROM autopilot_work WHERE tenant_id IN ('held','moving')")
    for (const id of ['held', 'moving']) progress(id, 'reply_sync', 'success', NOW + DAY)
    assert.deepEqual(await reasons('held', NOW + DAY), [])
    assert.deepEqual(await run(NOW + DAY), { mail: 0, operator: 0 })
  } finally { raw.close() }
})

test('#1090 follow-ups that stay held for a day alert; the workspace\'s own pause, a daily cap and a recovery do not', async () => {
  const { raw, account, progress, run, reasons } = fixture()
  try {
    for (const id of ['held', 'capped', 'failing']) {
      account(id)
      raw.prepare("INSERT INTO sequences(id,tenant_id,lead_id,message_id,to_email,status) VALUES (?,?,'l','m','lead@example.test','active')").run(`q-${id}`, id)
      progress(id, 'reply_sync', 'success', NOW + 2 * DAY)
    }
    progress('held', 'sequences', 'hold', null, 'consent_required')
    progress('capped', 'sequences', 'hold', null, 'daily_cap')
    progress('failing', 'sequences', 'failure', null)
    assert.deepEqual(await run(NOW), { mail: 0, operator: 0 })
    assert.deepEqual(await run(NOW + DAY - 1), { mail: 0, operator: 0 })
    assert.deepEqual(await run(NOW + DAY), { mail: 2, operator: 2 })
    assert.deepEqual(await reasons('held', NOW + DAY), ['send_held'])
    assert.deepEqual(await reasons('failing', NOW + DAY), ['send_held'])
    assert.deepEqual(await reasons('capped', NOW + DAY), [])
    // a tick where the work went out ends the hold; a later hold starts a new day
    progress('held', 'sequences', 'success', NOW + DAY)
    assert.deepEqual(await run(NOW + DAY + HOUR), { mail: 0, operator: 0 })
    assert.deepEqual(await reasons('held', NOW + DAY + HOUR), [])
    progress('held', 'sequences', 'hold', NOW + DAY, 'consent_required')
    assert.deepEqual(await run(NOW + DAY + 2 * HOUR), { mail: 0, operator: 0 })
    assert.deepEqual(await reasons('held', NOW + 2 * DAY), [])
  } finally { raw.close() }
})

test('#1090 a search stopped by an unreadable saved key alerts until the key is saved again', async () => {
  const { raw, account, run, reasons, mails } = fixture()
  try {
    for (const id of ['key', 'trial']) account(id)
    raw.exec(`
      INSERT INTO tenant_llm_keys(tenant_id,vendor,ciphertext,last4,validated_at) VALUES ('key','anthropic','ct','test',${NOW - 10}), ('trial','anthropic','ct','test',${NOW - 10});
      INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,error,finished_at)
        VALUES ('s','key','Fixture','fixture','fixture','failed','key_unreadable',${NOW});
      INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,error,finished_at,funded_by)
        VALUES ('t','trial','Fixture','fixture','fixture','failed','key_unreadable',${NOW},'trial');
    `)
    assert.deepEqual(await reasons('key', NOW), ['key_unreadable'])
    assert.deepEqual(await reasons('trial', NOW), [], 'a free search ran on the shared key: no evidence about this workspace\'s key')
    assert.deepEqual(await run(NOW), { mail: 1, operator: 1 })
    assert.match(mails()[0].body, /could not read your saved AI key/)
    raw.exec(`UPDATE tenant_llm_keys SET validated_at = ${NOW + 60} WHERE tenant_id = 'key'`)
    assert.deepEqual(await reasons('key', NOW + DAY), [])
    assert.deepEqual(await run(NOW + DAY), { mail: 0, operator: 0 })
  } finally { raw.close() }
})

test('#1090 reply checks with no success for six hours alert only while sending is switched on', async () => {
  const { raw, account, progress, run, reasons } = fixture()
  try {
    for (const id of ['reply', 'idle', 'fresh']) account(id)
    raw.exec("INSERT INTO autopilot_settings(tenant_id,enabled) VALUES ('reply',1), ('idle',0), ('fresh',1)")
    progress('reply', 'reply_sync', 'hold', null, 'reading_not_enabled')
    progress('idle', 'reply_sync', 'hold', null, 'reading_not_enabled')
    progress('fresh', 'reply_sync', 'success', NOW + 6 * HOUR - 60)
    assert.deepEqual(await run(NOW), { mail: 0, operator: 0 })
    assert.deepEqual(await reasons('reply', NOW + 6 * HOUR - 1), [])
    assert.deepEqual(await reasons('reply', NOW + 6 * HOUR), ['reply_stale'])
    assert.deepEqual(await reasons('idle', NOW + 6 * HOUR), [])
    assert.deepEqual(await reasons('fresh', NOW + 6 * HOUR), [])
    assert.deepEqual(await run(NOW + 6 * HOUR), { mail: 1, operator: 1 })
    progress('reply', 'reply_sync', 'success', NOW + 7 * HOUR)
    assert.deepEqual(await reasons('reply', NOW + 7 * HOUR), [])
    // the operator's switch is off: nothing is being sent, so a quiet reply check is not a stall
    const off = fixture({ ...ENV, AUTOPILOT_ENABLED: undefined })
    try {
      off.account('reply')
      off.raw.exec("INSERT INTO autopilot_settings(tenant_id,enabled) VALUES ('reply',1)")
      assert.deepEqual(await off.run(NOW), { mail: 0, operator: 0 })
      assert.deepEqual(await off.reasons('reply', NOW + DAY), [])
    } finally { off.raw.close() }
  } finally { raw.close() }
})

// #2037 (live on dazl.ai, beta switch off): a workspace whose stored setting still says autopilot is on was told
// "dazl has not been able to check for replies ... while scheduled sending is on" while Settings said autopilot is not
// available during the beta. Without the beta switch (lib/beta.ts) nothing is scheduled, so neither notice holds.
test('#2037 while autopilot is not available during the beta, a stored autopilot setting raises no reply or held-sending notice', async () => {
  const facts = (f: ReturnType<typeof fixture>) => {
    f.account('kept')
    f.raw.exec(`INSERT INTO autopilot_settings(tenant_id,enabled) VALUES ('kept',1);
      INSERT INTO autopilot_work(message_id,tenant_id,lead_id,reason,authority,created_at) VALUES ('m1','kept','l','consent_required','{}',${NOW - DAY});`)
    f.progress('kept', 'reply_sync', 'hold', null, 'reading_not_enabled')
  }
  const beta = fixture({ ...ENV, AUTOPILOT_AVAILABLE: undefined })
  const available = fixture()
  try {
    facts(beta); facts(available)
    // the tick times each condition from the first time it sees it (lib/ops/workspace-stalls.ts inspect), so both run once first
    await available.run(NOW)
    assert.deepEqual(await beta.run(NOW), { mail: 0, operator: 0 })
    assert.deepEqual(await available.reasons('kept', NOW + DAY), ['send_held', 'reply_stale'], 'the same workspace with autopilot available')
    assert.deepEqual(await beta.reasons('kept', NOW + DAY), [])
    assert.deepEqual(await beta.run(NOW + DAY), { mail: 0, operator: 0 })
  } finally { beta.raw.close(); available.raw.close() }
})

test('#1090 a search still running past its deadline alerts its own workspace', async () => {
  const { raw, account, run, reasons } = fixture()
  try {
    for (const id of ['stuck', 'running']) account(id)
    const add = raw.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,claimed_at) VALUES (?,?,'Fixture','fixture','fixture','running',?)")
    add.run('old', 'stuck', NOW - SCAN_STUCK_AFTER_S - 1)
    add.run('new', 'running', NOW - 60)
    assert.deepEqual(await reasons('stuck', NOW), ['search_stuck'])
    assert.deepEqual(await reasons('running', NOW), [])
    assert.deepEqual(await run(NOW), { mail: 1, operator: 1 })
    raw.exec("UPDATE scan_jobs SET status = 'failed', error = 'timeout' WHERE id = 'old'; UPDATE scan_jobs SET status = 'done' WHERE id = 'new'")
    assert.deepEqual(await reasons('stuck', NOW + DAY), [])
    assert.deepEqual(await run(NOW + DAY), { mail: 0, operator: 0 })
  } finally { raw.close() }
})

test('#1090 tenant isolation, two stalled workspaces: each account gets only its own mail; the operator gets hashes and counts, nothing else', async () => {
  const { raw, account, alerts, posted, run, reasons, mails } = fixture()
  try {
    account('first-owner')
    account('second-owner')
    account('unverified-owner', false)
    account('deleted-owner')
    const gmail = raw.prepare("INSERT INTO gmail_accounts(tenant_id,email,refresh_ct,status) VALUES(?, ?, 'ct', 'needs_reconnect')")
    for (const id of ['first-owner', 'second-owner', 'unverified-owner', 'deleted-owner']) gmail.run(id, `sender-${id}@mailbox.example.test`)
    raw.exec(`
      INSERT INTO tenant_llm_keys(tenant_id,vendor,ciphertext,last4,validated_at) VALUES ('second-owner','anthropic','ct','test',${NOW - 10});
      INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,error,finished_at)
        VALUES ('s','second-owner','Private Business Name','private industry','private place','failed','key_unreadable',${NOW});
    `)
    assert.deepEqual(await run(NOW), { mail: 1, operator: 1 })
    // a workspace deleted between two ticks, with a row of its own still to be erased: never written to or mailed again
    raw.exec(`DELETE FROM workspace_stall_state WHERE tenant_id = 'deleted-owner';
      INSERT INTO tenant_tombstones(deleted_tenant,requested_at,requested_by,state,policy) VALUES ('deleted-owner',${NOW},'owner','requested','{}')`)
    assert.deepEqual(await run(NOW + HOUR), { mail: 1, operator: 2 })
    assert.deepEqual(await reasons('first-owner', NOW + HOUR), ['gmail_reconnect'])
    assert.deepEqual(await reasons('second-owner', NOW + HOUR), ['gmail_reconnect', 'key_unreadable'])
    const sent = mails()
    // the key notice went out at NOW (no waiting period); the reconnect joins it a day later, never a second mail today
    assert.deepEqual(sent.map(m => m.to_email), ['first-owner@accounts.example.test', 'second-owner@accounts.example.test'])
    assert.doesNotMatch(sent[0].body, /AI key/)
    assert.match(sent[1].body, /AI key/)
    for (const m of sent) assert.doesNotMatch(m.body, /sender-|Private|private|unverified|deleted/)
    // operator: one message per tick, to the configured destination only
    assert.deepEqual([...new Set(posted)], ['https://alerts.example.test/hook'])
    const all = JSON.stringify(alerts)
    assert.doesNotMatch(all, /owner|accounts\.example|mailbox\.example|sender-|Private|private/)
    const last = alerts.at(-1)!
    assert.equal(last.type, 'workspace_stall')
    assert.deepEqual(last.workspaces.map(w => w.tenant_hash).sort(), ['first-owner', 'unverified-owner'].map(hashOf).sort())
    assert.deepEqual(last.counts, { gmail_reconnect: 2 })
    for (const a of alerts) for (const w of a.workspaces) {
      assert.deepEqual(Object.keys(w).sort(), ['reasons', 'tenant_hash'])
      assert.match(w.tenant_hash, /^[0-9a-f]{12}$/)
      for (const r of w.reasons) assert.ok(r in WORKSPACE_STALL_COPY)
    }
    assert.equal((raw.prepare("SELECT count(*) AS c FROM workspace_stall_state WHERE tenant_id = 'deleted-owner'").get() as { c: number }).c, 0)
  } finally { raw.close() }
})

test('#1090 without an operator destination the workspace is still told, and nothing is posted', async () => {
  const { raw, account, posted, run, mails } = fixture({ SEQUENCES_ENABLED: '1', AUTOPILOT_ENABLED: '1' })
  try {
    account('key')
    raw.exec(`
      INSERT INTO tenant_llm_keys(tenant_id,vendor,ciphertext,last4,validated_at) VALUES ('key','anthropic','ct','test',${NOW - 10});
      INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,error,finished_at)
        VALUES ('s','key','Fixture','fixture','fixture','failed','key_unreadable',${NOW});
    `)
    assert.deepEqual(await run(NOW), { mail: 1, operator: 0 })
    assert.equal(posted.length, 0)
    assert.equal(mails().length, 1)
  } finally { raw.close() }
})
