// #1039: manual LinkedIn steps in a sequence. A LinkedIn step is something the person does themselves on LinkedIn: dazl
// drafts the words, shows the profile link it already holds, records what the person says they did, and waits. dazl
// sends nothing on LinkedIn and makes no request to it for this feature; the profile opens only in the person's browser.
//
// The default set beside the three emails: LinkedIn connect, Email 1, LinkedIn message, Email 2, Email 3.
//   - connect: due as soon as the sequence exists.
//   - message: due once the connect step is no longer waiting (done, skipped or removed) and a day has passed since
//     email 1 was sent, so it sits between email 1 and email 2 (which goes 3 days after email 1).
// The email steps never wait for a LinkedIn step and are never advanced by one. A sequence that stopped (a reply, an
// opt-out, the person's own stop) has no due LinkedIn steps. A LinkedIn reply the person records by hand stops the
// sequence the same way an email reply does.
//
// The words come only from the first email the person already reviewed (its opening line about the lead) and the
// person's name: no new claim, no link. The profile is the one stored for the lead's named person
// (lib/people/lead-person.ts); when none is stored the step has no link, and none is made up.
//
// Db layer only (SQLite and Postgres). The table is created in lib/outreach/sequences.ts migrateSequences and in
// the Postgres migration *_sequence_linkedin_steps.sql (lib/db/migrations/pg).
import { randomBytes } from 'node:crypto'
import type { Db, Tx, TxBody } from '../db/client.ts'
import { leadPerson } from '../people/lead-person.ts'
import { followupName, hasDraftSource } from './draft-copy.ts'

export type LinkedinStepKind = 'connect' | 'message'
export const LINKEDIN_STEP_KINDS: readonly LinkedinStepKind[] = ['connect', 'message']
export const isLinkedinStepKind = (v: unknown): v is LinkedinStepKind => v === 'connect' || v === 'message'
export const LINKEDIN_MESSAGE_GAP_S = 86_400 // the message step: a day after email 1
export const LINKEDIN_NOTE_MAX = 200         // a connection note has to fit LinkedIn's shortest note limit
// A sequence that can still take LinkedIn steps. 'done' is included: the emails have all gone, the person can still follow up.
const LIVE = "('draft','approved','active','done')"
const LIVE_SET = new Set(['draft', 'approved', 'active', 'done'])

export interface LinkedinStep {
  id: string; sequence_id: string; lead_id: string; kind: LinkedinStepKind; body: string
  profile_url: string | null; person_name: string | null; company: string | null
  status: 'pending' | 'done' | 'skipped'; done_at: number | null; replied_at: number | null
  due: boolean            // the person can do it now
  waiting: string | null  // why a step that is not done is not due yet, in plain words
  live: boolean           // its sequence has not stopped
}

// The opening line of the reviewed first email: its second paragraph, when the email has the composer's shape
// (greeting, opening line, offer, ...). One line, no link, or nothing.
function reviewedOpener(emailBody: string): string {
  const paras = emailBody.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean)
  if (paras.length < 4 || !/^(?:hi|hello|dear)\b/i.test(paras[0])) return ''
  const line = paras[1]
  return line.includes('\n') || line.length > 240 || hasDraftSource(line) || !/[.!]$/.test(line) ? '' : line
}
export function linkedinStepText(kind: LinkedinStepKind, name: string | null, emailBody: string): string {
  const who = followupName(name), opener = reviewedOpener(emailBody)
  if (kind === 'connect') {
    // Whole sentences only: an opening line that does not fit the note is left out, never cut.
    const withOpener = `Hi ${who}, ${opener} I would be glad to connect.`
    return opener && withOpener.length <= LINKEDIN_NOTE_MAX ? withOpener : `Hi ${who}, I would be glad to connect.`
  }
  return `Hi ${who},\n\nI also sent you a short email.${opener ? ` ${opener}` : ''}\n\nWould a short call this week make sense?\n\nThanks,`
}

// Adds the LinkedIn steps a sequence does not have yet (both by default). Returns how many were added: 0 for a sequence
// that is not this workspace's, has stopped, or already has them.
export async function createLinkedinSteps(db: Db, tenantId: string, sequenceId: string, kinds: readonly LinkedinStepKind[] = LINKEDIN_STEP_KINDS, now = Math.floor(Date.now() / 1000)): Promise<number> {
  const s = await db.get<{ lead_id: string; name: string | null; body: string | null }>(`SELECT s.lead_id, l.name, st.body
    FROM sequences s JOIN leads l ON l.id = s.lead_id JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = s.tenant_id
    LEFT JOIN sequence_steps st ON st.tenant_id = s.tenant_id AND st.sequence_id = s.id AND st.step = 1
    WHERE s.id = ? AND s.tenant_id = ? AND s.status IN ${LIVE}`, [sequenceId, tenantId])
  if (!s) return 0
  const rows = await db.all('SELECT connector, kind, value, label, source_url, retrieved_at FROM lead_enrichments WHERE lead_id = ? AND tenant_id = ?', [s.lead_id, tenantId])
  const person = leadPerson(rows.map(r => ({ ...r, retrieved_at: r.retrieved_at == null ? undefined : Number(r.retrieved_at) })), '')
  const profile = person?.linkedin ?? null
  // The step is addressed to the person the profile belongs to; without a profile, to the lead's own contact name.
  const name = (profile ? person?.name : null) ?? s.name ?? null
  let added = 0
  for (const kind of kinds) {
    if (!isLinkedinStepKind(kind)) continue
    added += (await db.run(`INSERT INTO sequence_linkedin_steps (id, tenant_id, sequence_id, lead_id, kind, body, profile_url, person_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant_id, sequence_id, kind) DO NOTHING`,
      [randomBytes(12).toString('hex'), tenantId, sequenceId, s.lead_id, kind, linkedinStepText(kind, name, s.body ?? ''), profile, name ? name.slice(0, 150) : null, now])).changes
  }
  return added
}
export const addLinkedinStep = async (db: Db, tenantId: string, sequenceId: string, kind: LinkedinStepKind, now = Math.floor(Date.now() / 1000)): Promise<boolean> =>
  (await createLinkedinSteps(db, tenantId, sequenceId, [kind], now)) === 1

interface Row { id: string; sequence_id: string; lead_id: string; kind: string; body: string; profile_url: string | null; person_name: string | null; status: string; done_at: number | null; replied_at: number | null; seq_status: string; msg_status: string | null; msg_sent_at: number | null; company: string | null }
const num = (v: number | string | null): number | null => v == null ? null : Number(v)

// Every LinkedIn step of this workspace (newest sequence first; connect before message), each with whether it is due now.
export async function linkedinSteps(db: Db, tenantId: string, now = Math.floor(Date.now() / 1000)): Promise<LinkedinStep[]> {
  const rows = await db.all<Row>(`SELECT t.id, t.sequence_id, t.lead_id, t.kind, t.body, t.profile_url, t.person_name, t.status, t.done_at, t.replied_at,
      s.status AS seq_status, m.status AS msg_status, m.sent_at AS msg_sent_at, l.company
    FROM sequence_linkedin_steps t
    JOIN sequences s ON s.id = t.sequence_id AND s.tenant_id = t.tenant_id
    LEFT JOIN outreach_messages m ON m.id = s.message_id AND m.tenant_id = s.tenant_id
    LEFT JOIN leads l ON l.id = t.lead_id
    WHERE t.tenant_id = ?
    ORDER BY s.created_at DESC, t.sequence_id, t.kind
    LIMIT 2000`, [tenantId])
  const connectWaiting = new Set(rows.filter(r => r.kind === 'connect' && r.status === 'pending').map(r => r.sequence_id))
  return rows.filter(r => isLinkedinStepKind(r.kind)).map(r => {
    const live = LIVE_SET.has(r.seq_status), sentAt = r.msg_status === 'sent' ? num(r.msg_sent_at) : null
    let waiting: string | null = null
    if (r.status === 'pending' && live && r.kind === 'message') {
      if (connectWaiting.has(r.sequence_id)) waiting = 'Comes after the LinkedIn connect step.'
      else if (sentAt === null) waiting = 'Comes a day after email 1 is sent.'
      else if (sentAt + LINKEDIN_MESSAGE_GAP_S > now) waiting = 'Comes a day after email 1 was sent.'
    }
    const status = r.status === 'done' || r.status === 'skipped' ? r.status : 'pending'
    return { id: r.id, sequence_id: r.sequence_id, lead_id: r.lead_id, kind: r.kind as LinkedinStepKind, body: r.body, profile_url: r.profile_url, person_name: r.person_name, company: r.company,
      status, done_at: num(r.done_at), replied_at: num(r.replied_at), due: status === 'pending' && live && waiting === null, waiting, live }
  })
}

// The person says they did the step (done: a dated touch) or chose not to (skipped: no touch). Only a step still waiting, in a
// sequence that has not stopped. False when nothing changed: not this workspace's step, already closed, or a stopped sequence.
export async function markLinkedinStep(db: Db, tenantId: string, stepId: string, to: 'done' | 'skipped', now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  return (await db.run(`UPDATE sequence_linkedin_steps SET status = ?, done_at = ?
    WHERE id = ? AND tenant_id = ? AND status = 'pending'
      AND EXISTS (SELECT 1 FROM sequences s WHERE s.id = sequence_linkedin_steps.sequence_id AND s.tenant_id = sequence_linkedin_steps.tenant_id AND s.status IN ${LIVE})`,
    [to === 'done' ? 'done' : 'skipped', to === 'done' ? now : null, stepId, tenantId])).changes === 1
}

// Steps can be removed while they are still waiting. A done or skipped step is a record and stays.
export async function removeLinkedinStep(db: Db, tenantId: string, stepId: string): Promise<boolean> {
  return (await db.run("DELETE FROM sequence_linkedin_steps WHERE id = ? AND tenant_id = ? AND status = 'pending'", [stepId, tenantId])).changes === 1
}

// The person got a reply on LinkedIn to a step they did. Recorded with its time, and the sequence stops as it does for an
// email reply: no later email step sends and no LinkedIn step comes due. The conversation is in the person's hands.
export async function recordLinkedinReply(db: Db, tenantId: string, stepId: string, now = Math.floor(Date.now() / 1000)): Promise<boolean> {
  return db.tx(function* (t: Tx): TxBody<boolean> {
    const step = yield* t.get<{ sequence_id: string }>("SELECT sequence_id FROM sequence_linkedin_steps WHERE id = ? AND tenant_id = ? AND status = 'done' AND replied_at IS NULL", [stepId, tenantId])
    if (!step) return false
    yield* t.run('UPDATE sequence_linkedin_steps SET replied_at = ? WHERE id = ? AND tenant_id = ?', [now, stepId, tenantId])
    yield* t.run("UPDATE sequences SET status = 'replied', stop_reason = 'reply' WHERE id = ? AND tenant_id = ? AND status IN ('draft','approved','active')", [step.sequence_id, tenantId])
    return true
  })
}
