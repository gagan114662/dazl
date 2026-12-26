// `npm run why:customers`: how far real customers get, from sign-up to a reply, and the first thing that stops them. Read-only, from
// the rows dazl already stores, on the host with its store (like scripts/activation-report.mts). Counts, stage names and fixed reason
// codes only: never an address, a name, a workspace id, a request or a message.
//
// Who counts. One workspace, by its founder's account. Left out: reserved test domains, the growth workspace's members and the
// operator's own listed test accounts. An address nobody confirmed is not a customer yet: a sign-up form collects invented addresses
// too, so those are counted apart and never as customers lost. (An account from before confirmation was asked for counts once it has
// done something.) An invitee counts only if they have activity in their own workspace. Work in the inviting workspace
// stays with that workspace's founder.
import type { Db } from '../db/client.ts'
import { syntheticEmail } from '../growth/funnel.ts'
import { COPY_OUT_WORDS } from '../outreach/copy-out-text.ts'
import { PERSON_REPLY, sqlList } from '../outreach/needs-owner.ts'
import { EXPECTED_SCAN_ENDINGS, FAULT_SCAN_ENDINGS } from '../scan/failure-report.ts'
import { chatgptTestUser } from '../llm/chatgpt-test.ts'
import { subscriptionLink } from '../llm/subscription-provider.ts'
import { limitedToEarlyAccounts } from '../scan/waiting-list.ts'

type Env = Record<string, string | undefined>
export const STEPS = ['confirmed', 'searched', 'search_finished', 'got_leads', 'mailbox', 'drafted', 'approved', 'sent', 'replied'] as const
export type Step = typeof STEPS[number]
const SAID: Record<Step, string> = {
  confirmed: 'have a working account', searched: 'started a search', search_finished: 'had a search finish', got_leads: 'got at least one lead',
  mailbox: 'connected a mailbox', drafted: 'have a draft', approved: 'approved an email', sent: 'sent an email', replied: 'got a reply',
}
// Fewer customers than this say what happened to them, not what happens to customers.
export const FEW = 5

export interface Customers {
  days: number
  accounts: number
  unconfirmed: number
  /** customers who reached each step at least once */
  reached: Record<Step, number>
  /** customers whose furthest step was this one */
  stopped: Record<Step, number>
  failedSearches: ReadonlyMap<string, number>
  heldEmails: ReadonlyMap<string, number>
  waitingList: 'open' | 'subscription' | 'early_access'
  /** the app's list of the operator's own accounts was loaded; without it they are counted as customers */
  testListLoaded: boolean
}

// Stored reasons can contain provider or customer text even when they look like codes.
const SEARCH_REASONS = new Set([...EXPECTED_SCAN_ENDINGS, ...FAULT_SCAN_ENDINGS, 'provider_failed'])
const MAIL_REASONS = new Set([
  ...Object.keys(COPY_OUT_WORDS),
  'skipped', 'uncertain', 'warmup_manual', 'held_domain_cap', 'send_failed', 'send_interrupted', 'send_outcome_unknown',
  'gmail_reconnect_needed', 'gmail_unavailable', 'gmail_rate_limited', 'gmail_rejected', 'connection_replaced',
  'smtp_unavailable', 'smtp_reconnect_needed', 'smtp_rejected', 'no_mailbox', 'policy_stop',
])
const tally = (rows: readonly { id: string; reason: unknown }[], who: ReadonlySet<string>, known: ReadonlySet<string>) => {
  const out = new Map<string, number>()
  for (const r of rows) if (who.has(r.id)) {
    const label = typeof r.reason === 'string' && known.has(r.reason) ? r.reason : r.reason ? 'other' : 'no reason recorded'
    out.set(label, (out.get(label) ?? 0) + 1)
  }
  return out
}

/** app: the store with accounts; scan: the store with searches, leads and mail (the same one unless they are split). Any read that fails throws: a partial answer would read as customers lost. */
export async function readCustomers(app: Db, scan: Db, o: { now: number; days: number; env?: Env }): Promise<Customers> {
  const env = o.env ?? process.env, since = o.now - o.days * 86400, growth = env.DAZL_GROWTH_TENANT_ID ?? ''
  const members = await app.all<{ tenant_id: string; member_id: string; role: string }>('SELECT tenant_id, member_id, role FROM memberships')
  const own = new Set([growth, ...members.filter(m => growth && m.tenant_id === growth).map(m => m.member_id)])
  // an operator's listed test workspace covers its owner's own account as well
  for (const m of members) if (chatgptTestUser(m.tenant_id, env) && m.role === 'owner') own.add(m.member_id)
  const invited = new Set((await app.all<{ id: string }>('SELECT accepted_by AS id FROM invitations WHERE accepted_at IS NOT NULL AND accepted_by IS NOT NULL')).map(i => i.id))
  const users = (await app.all<{ id: string; email: string; ok: unknown; must: unknown }>('SELECT id, email, email_verified_at AS ok, email_confirmation_required AS must FROM users WHERE created_at >= ? AND created_at <= ?', [since, o.now]))
    .filter(u => !own.has(u.id) && !chatgptTestUser(u.id, env) && !syntheticEmail(u.email.trim().toLowerCase()))
  const confirmed = new Set(users.filter(u => u.ok !== null).map(u => u.id))
  // An account made when no confirmation was asked for is a customer once it has done something; until then nobody has shown it is real.
  const unasked = new Set(users.filter(u => u.ok === null && Number(u.must) === 0).map(u => u.id))

  const ids = async (db: Db, sql: string) => new Set((await db.all<{ id: string }>(sql)).map(r => r.id))
  const SEARCH = "query IS NOT NULL AND query <> '' AND csv_domain IS NULL AND NOT (industry = 'test only' AND location = 'test only')"
  const at: Record<Step, Set<string>> = {
    confirmed,
    searched: await ids(scan, `SELECT DISTINCT user_id AS id FROM scan_jobs WHERE ${SEARCH}`),
    search_finished: await ids(scan, `SELECT DISTINCT user_id AS id FROM scan_jobs WHERE ${SEARCH} AND status = 'done'`),
    got_leads: await ids(scan, `SELECT DISTINCT j.user_id AS id FROM scan_jobs j WHERE ${SEARCH} AND EXISTS (SELECT 1 FROM leads l WHERE l.scan_job_id = j.id AND l.quarantined_at IS NULL)`),
    mailbox: new Set([...await ids(scan, 'SELECT tenant_id AS id FROM gmail_accounts'), ...await ids(scan, 'SELECT DISTINCT tenant_id AS id FROM mailbox_connections'), ...await ids(app, 'SELECT DISTINCT tenant_id AS id FROM mailbox_connections')]),
    drafted: await ids(scan, 'SELECT DISTINCT tenant_id AS id FROM outreach_messages WHERE test = 0'),
    approved: await ids(scan, `SELECT DISTINCT m.tenant_id AS id FROM outreach_messages m
      WHERE m.test = 0 AND (
        m.approved_hash IS NOT NULL OR m.status IN ('approved', 'sending', 'sent', 'uncertain')
        OR (m.status = 'skipped' AND EXISTS (
          SELECT 1 FROM outreach_signal_context c WHERE c.message_id = m.id AND c.tenant_id = m.tenant_id
        ))
      )`),
    sent: await ids(scan, 'SELECT DISTINCT tenant_id AS id FROM outreach_messages WHERE test = 0 AND sent_at IS NOT NULL'),
    replied: await ids(scan, `SELECT DISTINCT i.tenant_id AS id FROM inbound_messages i JOIN outreach_messages m ON m.id = i.outreach_message_id AND m.tenant_id = i.tenant_id WHERE m.test = 0 AND i.classification IN ${sqlList(PERSON_REPLY)}`),
  }
  // Every account has a personal workspace. Its existence alone cannot distinguish an invite-only teammate.
  const ownActivity = (id: string) => STEPS.some(s => s !== 'confirmed' && at[s].has(id))
  const cohort = users.filter(u => !invited.has(u.id) || ownActivity(u.id))
  const customers = cohort.filter(u => confirmed.has(u.id) || (unasked.has(u.id) && ownActivity(u.id))).map(u => u.id), who = new Set(customers)
  const zero = () => Object.fromEntries(STEPS.map(s => [s, 0])) as Record<Step, number>
  const reached = zero(), stopped = zero()
  for (const id of customers) {
    // Each step from its own rows: a mailbox may be connected before any search, and an imported list has drafts and no search.
    for (const s of STEPS) if (s === 'confirmed' || at[s].has(id)) reached[s]++
    const furthest = STEPS.filter(s => s !== 'mailbox' && (s === 'confirmed' || at[s].has(id))).at(-1)!
    stopped[furthest === 'got_leads' && at.mailbox.has(id) ? 'mailbox' : furthest]++
  }
  const waitingList = limitedToEarlyAccounts(env) ? (subscriptionLink(env) ? 'subscription' : 'early_access') : 'open'
  return {
    days: o.days, accounts: customers.length, unconfirmed: cohort.length - customers.length, reached, stopped, waitingList,
    testListLoaded: (env.DAZL_CHATGPT_TEST_USERS ?? '').split(',').some(id => chatgptTestUser(id.trim(), env)),
    failedSearches: tally(await scan.all(`SELECT user_id AS id, error AS reason FROM scan_jobs WHERE ${SEARCH} AND status = 'failed' AND created_at >= ?`, [since]), who, SEARCH_REASONS),
    heldEmails: tally(await scan.all(`SELECT tenant_id AS id,
      CASE WHEN status = 'skipped' THEN coalesce(error, 'skipped') ELSE coalesce(error, hold_reason, status) END AS reason
      FROM outreach_messages WHERE test = 0 AND sent_at IS NULL AND status <> 'sent' AND created_at >= ?
        AND (hold_reason IS NOT NULL OR error IS NOT NULL OR status IN ('uncertain', 'skipped'))`, [since]), who, MAIL_REASONS),
  }
}

export function customerReport(c: Customers): string {
  const lines = [`Customers who signed up in the last ${c.days} days (test accounts left out)`, `Signed up and confirmed or active: ${c.accounts} · never confirmed their address: ${c.unconfirmed}`]
  if (!c.testListLoaded) lines.push("Warning: the list of the owner's own accounts was not loaded, so they may be counted below. Run this with the app's environment.")
  if (c.waitingList === 'subscription') lines.push('Waiting list: ON. Only the listed test accounts can search on the operator’s subscription.')
  if (c.waitingList === 'early_access') lines.push('Waiting list: ON for API-key searches. Only listed accounts with a verified address can search.')
  // the step most customers got no further than, except the last one, which is the goal
  const most = Math.max(0, ...STEPS.slice(0, -1).map(s => c.stopped[s])), stuck = most ? STEPS.slice(0, -1).find(s => c.stopped[s] === most)! : null
  lines.push('')
  for (const s of STEPS) lines.push(`  ${String(c.reached[s]).padStart(4)}  ${SAID[s]}${c.stopped[s] && s !== 'replied' ? `   (${c.stopped[s]} got no further)` : ''}${s === stuck ? '   <- most stop here' : ''}`)
  const table = (title: string, m: ReadonlyMap<string, number>) => {
    if (!m.size) return
    lines.push('', title)
    for (const [k, n] of [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6)) lines.push(`  ${String(n).padStart(4)}  ${k}`)
  }
  table('Why their searches failed (searches):', c.failedSearches)
  table('Why their emails did not go out (emails):', c.heldEmails)
  const after = stuck ? STEPS[STEPS.indexOf(stuck) + 1] : null
  const next = c.waitingList === 'subscription' ? 'Owner decision: new customers cannot search until searches run on API keys (#2491).'
    : c.waitingList === 'early_access' ? 'Owner decision: review the early-access list before using first-search drop-off to judge activation (#2491).'
    : c.accounts === 0 ? 'No customer yet. Invite one person and watch them go from sign-up to a sent email.'
    : c.accounts < FEW ? `Only ${c.accounts} customers, too few to rank. Ask the ones who stopped what stopped them, and fix that first.`
    : !stuck || !after ? 'Every customer got a reply. Bring in more customers.'
    : `Find why ${c.stopped[stuck]} of ${c.accounts} customers never ${after === 'mailbox' ? 'connected a mailbox' : SAID[after].replace(/^have /, 'had ')}, and fix that one step.`
  lines.push('', `Next: ${next}`)
  return lines.join('\n')
}
