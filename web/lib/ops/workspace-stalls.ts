// #1090: tell a workspace, and the operator, when that workspace's work has stopped making progress while every
// scheduler run is still 'ok'. lib/ops/stalls.ts holds the public COUNTS (/api/health/scheduler); this is the
// per-workspace side: which conditions hold for one workspace, the notice the app shows it, one email a day to the
// account that owns it, and one operator message a day that names a workspace only by a hash of its id.
//   gmail_reconnect  the mailbox has needed reconnecting for an hour or longer;
//   send_held        sending is switched on and nothing has gone out for a day: autopilot's first touches have all
//                    waited HELD_AFTER_S (the same rule as stalls.ts held_over_24h), or the follow-up pass has ended in
//                    a failure or a hold that is not the workspace's own pause, cap or warm-up for that long;
//   key_unreadable   a search on the workspace's own key stopped because the saved key could not be read, and no key
//                    has been saved since (the rule of lib/llm/key-evidence.ts);
//   reply_stale      sending is switched on and the reply check has not succeeded for six hours;
//   search_stuck     a search is still 'running' past the point the reaper should have ended it (stalls.ts scans_stuck).
// When a condition started is not recorded anywhere else (a mailbox has a status, not the time it changed), so the
// tick notes the first time it sees one in workspace_stall_state and clears it when the condition is gone. The same
// row holds when the workspace and the operator were last told: each at most once per day per workspace.
// Every read and write names one workspace. The operator message carries reason names, counts and hashes: no
// address, name or text of the workspace. Db layer (SQLite and Postgres: migrations/pg/0097_workspace_stall_state.sql).
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Db, Tx, TxBody } from '../db/client.ts'
import { sendSystemMail } from '../system-mail.ts'
import { alertRequest } from './alert-destination.ts'
import { alertNote, captureError } from './errors.ts'
import { HELD_AFTER_S, SCAN_STUCK_AFTER_S } from './stalls.ts'

const HOUR = 3600
export const RECONNECT_AFTER_S = HOUR
export const REPLY_STALE_AFTER_S = 6 * HOUR
export const REPEAT_AFTER_S = 24 * HOUR
type Env = Record<string, string | undefined>

export const WORKSPACE_STALL_COPY = {
  gmail_reconnect: { text: 'Gmail needs reconnecting before dazl can send your emails.', href: '/app/connect-gmail', action: 'Reconnect Gmail' },
  send_held: { text: 'Your scheduled emails have not gone out for at least a day.', href: '/app/outreach', action: 'Review Outreach' },
  key_unreadable: { text: 'A search stopped because dazl could not read your saved AI key.', href: '/app/settings', action: 'Save your AI key again' },
  reply_stale: { text: 'dazl has not been able to check for replies for at least six hours while scheduled sending is on.', href: '/app/settings#replies', action: 'Review reply settings' },
  search_stuck: { text: 'A search stopped making progress and did not finish.', href: '/app', action: 'Start it again' },
} as const
export type StallReason = keyof typeof WORKSPACE_STALL_COPY

export function migrateWorkspaceStalls(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS workspace_stall_state (
    tenant_id TEXT PRIMARY KEY,
    gmail_since INTEGER,
    sequences_since INTEGER,
    reply_since INTEGER,
    mail_at INTEGER,
    operator_at INTEGER
  )`)
}

type State = { gmail_since: number | null; sequences_since: number | null; reply_since: number | null; mail_at: number | null; operator_at: number | null }
type Facts = State & {
  gmail: number; autopilot_enabled: number; autopilot_held: number; sequences_enabled: number; sequences_held: number
  key_unreadable: number; search_stuck: number; last_reply: number | null
}

// Every workspace that could have a condition, or still has a row to clear. Ids only.
const candidateTenants = `
  SELECT tenant_id FROM workspace_stall_state
  UNION SELECT tenant_id FROM gmail_accounts WHERE status = 'needs_reconnect'
  UNION SELECT tenant_id FROM autopilot_settings WHERE enabled = 1 AND paused = 0
  UNION SELECT tenant_id FROM sequences WHERE status IN ('approved','active')
  UNION SELECT user_id AS tenant_id FROM scan_jobs WHERE status = 'failed' AND error = 'key_unreadable' AND funded_by != 'trial'
  UNION SELECT user_id AS tenant_id FROM scan_jobs WHERE status = 'running' AND COALESCE(claimed_at, created_at) < ?`

// One workspace's facts in one statement: every table is read by that workspace's id only.
// Parameters: workspace id, now - HELD_AFTER_S, now, now - SCAN_STUCK_AFTER_S.
const factsSql = `WITH workspace AS (SELECT CAST(? AS TEXT) AS tenant_id)
SELECT st.gmail_since, st.sequences_since, st.reply_since, st.mail_at, st.operator_at,
  CASE WHEN g.status = 'needs_reconnect' THEN 1 ELSE 0 END AS gmail,
  CASE WHEN a.enabled = 1 AND a.paused = 0 THEN 1 ELSE 0 END AS autopilot_enabled,
  CASE WHEN EXISTS (SELECT 1 FROM autopilot_work w WHERE w.tenant_id = ws.tenant_id)
    AND NOT EXISTS (SELECT 1 FROM autopilot_work w WHERE w.tenant_id = ws.tenant_id AND w.created_at > ?) THEN 1 ELSE 0 END AS autopilot_held,
  CASE WHEN COALESCE(a.paused, 0) = 0 AND EXISTS (SELECT 1 FROM sequences s WHERE s.tenant_id = ws.tenant_id
    AND s.status IN ('approved','active')) THEN 1 ELSE 0 END AS sequences_enabled,
  CASE WHEN q.last_outcome = 'failure'
    OR (q.last_outcome = 'hold' AND COALESCE(q.last_hold, '') NOT IN ('paused','daily_cap','warmup','off','autopilot_off','followups_off'))
    THEN 1 ELSE 0 END AS sequences_held,
  CASE WHEN EXISTS (SELECT 1 FROM scan_jobs j WHERE j.user_id = ws.tenant_id AND j.status = 'failed'
    AND j.error = 'key_unreadable' AND j.funded_by != 'trial'
    AND EXISTS (SELECT 1 FROM tenant_llm_keys k WHERE k.tenant_id = ws.tenant_id
      AND k.validated_at <= COALESCE(j.finished_at, ?))) THEN 1 ELSE 0 END AS key_unreadable,
  CASE WHEN EXISTS (SELECT 1 FROM scan_jobs j WHERE j.user_id = ws.tenant_id AND j.status = 'running'
    AND COALESCE(j.claimed_at, j.created_at) < ?) THEN 1 ELSE 0 END AS search_stuck,
  p.last_success_at AS last_reply
FROM workspace ws
LEFT JOIN workspace_stall_state st ON st.tenant_id = ws.tenant_id
LEFT JOIN gmail_accounts g ON g.tenant_id = ws.tenant_id
LEFT JOIN autopilot_settings a ON a.tenant_id = ws.tenant_id
LEFT JOIN scheduler_progress q ON q.tenant_id = ws.tenant_id AND q.kind = 'sequences'
LEFT JOIN scheduler_progress p ON p.tenant_id = ws.tenant_id AND p.kind = 'reply_sync'`
const factsParams = (tenantId: string, now: number) => [tenantId, now - HELD_AFTER_S, now, now - SCAN_STUCK_AFTER_S]

// What holds now, and since when for the three conditions that have a waiting period. A condition first seen in this
// call counts from now, so reading (the app's notice) never alerts on something the tick has not yet timed.
function inspect(f: Facts, now: number, env: Env) {
  // The operator's switches (lib/outreach/autopilot.ts autopilotAvailable, lib/outreach/sequences.ts): while one is
  // off nothing is sent for anyone, which is not this workspace's stall and not something it can act on.
  const autopilot = env.AUTOPILOT_ENABLED === '1' && env.AUTOPILOT_KILL !== '1' && Number(f.autopilot_enabled) === 1
  const sequences = env.SEQUENCES_ENABLED === '1' && env.AUTOPILOT_KILL !== '1' && Number(f.sequences_enabled) === 1
  const since = (v: number | null) => v === null || v === undefined ? now : Number(v)
  const gmail = Number(f.gmail) === 1 ? since(f.gmail_since) : null
  const held = sequences && Number(f.sequences_held) === 1 ? since(f.sequences_since) : null
  const reply = autopilot || sequences ? since(f.reply_since) : null
  const reasons: StallReason[] = []
  if (gmail !== null && gmail <= now - RECONNECT_AFTER_S) reasons.push('gmail_reconnect')
  if ((autopilot && Number(f.autopilot_held) === 1) || (held !== null && held <= now - HELD_AFTER_S)) reasons.push('send_held')
  if (Number(f.key_unreadable) === 1) reasons.push('key_unreadable')
  if (reply !== null && Math.max(reply, Number(f.last_reply ?? 0)) <= now - REPLY_STALE_AFTER_S) reasons.push('reply_stale')
  if (Number(f.search_stuck) === 1) reasons.push('search_stuck')
  return { gmail, held, reply, reasons }
}

// The conditions that hold for one workspace right now. Read-only: the app's notice calls this for the signed-in
// workspace; only the tick (below) writes.
export async function workspaceStallReasons(db: Db, tenantId: string, now = Math.floor(Date.now() / 1000), env: Env = process.env): Promise<StallReason[]> {
  const facts = await db.get<Facts>(factsSql, factsParams(tenantId, now))
  return facts ? inspect(facts, now, env).reasons : []
}

const due = (at: number | null, now: number) => at === null || at === undefined || Number(at) <= now - REPEAT_AFTER_S
type Recipient = { id: string; email: string }
type Alert = { tenant_hash: string; reasons: StallReason[] }
type Options = { now?: number; env?: Env; fetchImpl?: typeof fetch; fence?: (t: Tx) => TxBody<void> }

// One workspace, one transaction: note or clear when its conditions started, and take today's mail and operator
// claims if they are free. The claim commits before anything is sent, so two scheduler instances cannot both send.
function* claim(t: Tx, tenantId: string, now: number, env: Env, operatorEnabled: boolean, fence?: Options['fence']) {
  if (fence) yield* fence(t)
  // A deleted workspace gets no row (and so no mail): its tombstone is checked in the insert itself.
  yield* t.run(`INSERT INTO workspace_stall_state (tenant_id)
    SELECT ? WHERE NOT EXISTS (SELECT 1 FROM tenant_tombstones WHERE deleted_tenant = ?)
    ON CONFLICT (tenant_id) DO NOTHING`, [tenantId, tenantId])
  if (!(yield* t.get('SELECT 1 AS x FROM workspace_stall_state WHERE tenant_id = ?', [tenantId]))) return null
  // Take the row's lock before reading it, so a second instance waits here and then sees this one's claims.
  yield* t.run('UPDATE workspace_stall_state SET gmail_since = gmail_since WHERE tenant_id = ?', [tenantId])
  const f = yield* t.get<Facts>(factsSql, factsParams(tenantId, now))
  if (!f) return null
  const { gmail, held, reply, reasons } = inspect(f, now, env)
  let recipient: Recipient | undefined
  // The account that owns the workspace, and only once it has confirmed its address (as lib/play-mail.ts).
  if (reasons.length && due(f.mail_at, now)) {
    recipient = yield* t.get<Recipient>(`SELECT id, email FROM users WHERE email_verified_at IS NOT NULL
      AND id = COALESCE((SELECT created_by FROM organizations WHERE id = ?), ?)`, [tenantId, tenantId])
  }
  const operator = reasons.length > 0 && operatorEnabled && due(f.operator_at, now)
  if (!reasons.length && gmail === null && held === null && reply === null && due(f.mail_at, now) && due(f.operator_at, now)) {
    yield* t.run('DELETE FROM workspace_stall_state WHERE tenant_id = ?', [tenantId])
  } else {
    yield* t.run(`UPDATE workspace_stall_state SET gmail_since = ?, sequences_since = ?, reply_since = ?, mail_at = ?, operator_at = ?
      WHERE tenant_id = ?`, [gmail, held, reply, recipient ? now : f.mail_at, operator ? now : f.operator_at, tenantId])
  }
  return { recipient, reasons, operator }
}

export const tenantHash = (tenantId: string) => createHash('sha256').update(tenantId).digest('hex').slice(0, 12)
const OPERATOR_BATCH = 25 // keeps one message under the destination's text limit when many workspaces stall together

// Run from the scheduled tick, fenced by its lease. Returns how many account mails went out and how many workspaces
// the operator was told about. A send that fails is not retried until the next day's claim: the notice in the app
// does not depend on it, and a mail the server may have accepted must not go out twice.
export async function sendWorkspaceStallAlerts(db: Db, { now = Math.floor(Date.now() / 1000), env = process.env, fetchImpl = fetch, fence }: Options = {}): Promise<{ mail: number; operator: number }> {
  const sink = env.OPS_ALERT_WEBHOOK_URL
  const operatorEnabled = alertRequest(sink, {}, 'dazl workspace stall') !== null
  const found = await db.all<{ tenant_id: string }>(candidateTenants, [now - SCAN_STUCK_AFTER_S])
  const alerts: Alert[] = []
  const base = (env.PUBLIC_BASE_URL || 'https://dazl.ai').replace(/\/+$/, '')
  let mail = 0
  for (const { tenant_id: tenantId } of found) {
    const notice = await db.tx(t => claim(t, tenantId, now, env, operatorEnabled, fence))
    if (!notice) continue
    const { recipient, reasons, operator } = notice
    if (operator) alerts.push({ tenant_hash: tenantHash(tenantId), reasons })
    if (!recipient) continue
    const text = reasons.map(reason => {
      const copy = WORKSPACE_STALL_COPY[reason]
      return `${copy.text}\n${copy.action}: ${base}${copy.href}`
    }).join('\n\n')
    try {
      await sendSystemMail(db, { userId: recipient.id, to: recipient.email, subject: 'Your dazl workspace needs attention', text }, env)
      mail++
    } catch {
      // a transport error can carry the recipient: record that it failed, never the error itself
      captureError(new Error('Workspace stall mail unavailable'), { source: 'worker', where: 'tick:workspace-stall-mail' })
    }
  }
  let operator = 0
  for (let i = 0; i < alerts.length; i += OPERATOR_BATCH) {
    const workspaces = alerts.slice(i, i + OPERATOR_BATCH)
    const counts: Partial<Record<StallReason, number>> = {}
    for (const row of workspaces) for (const reason of row.reasons) counts[reason] = (counts[reason] ?? 0) + 1
    const text = `dazl: ${workspaces.length} workspace(s) need attention\n` +
      workspaces.map(row => `${row.tenant_hash} ${row.reasons.join(', ')}`).join('\n')
    const request = alertRequest(sink, { type: 'workspace_stall', counts, workspaces }, text)
    if (!request) continue
    try {
      const response = await fetchImpl(request.url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: request.body, signal: AbortSignal.timeout(5000), redirect: 'error' })
      if (response.ok) operator += workspaces.length
      else alertNote({ type: 'alert_delivery', sink: 'alert', status: response.status })
    } catch {
      alertNote({ type: 'alert_delivery', sink: 'alert', reason: 'network' })
    }
  }
  return { mail, operator }
}
