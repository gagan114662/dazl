import { randomBytes } from 'node:crypto'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import Database from 'better-sqlite3'
import { EMAIL_RE } from '../lib/gmail/mime.ts'
import { auditAt } from '../lib/outreach/autopilot.ts'
import { imapReadingMailbox, sendingMailbox } from '../lib/outreach/mailbox.ts'
import { approve, isInboxFixtureAddress, isSuppressed, OutreachError, sendMessage, testRecipientApproved, type Deps } from '../lib/outreach/service.ts'
import { norm } from '../lib/outreach/store.ts'
import { configuredTestInbox } from '../lib/outreach/test-inbox.ts'

const LABEL = 'Owned inbox check (test only)'
const SUBJECT = 'dazl mailbox check'
const BODY = 'This message verifies delivery and reply reading between two owned test inboxes. It is not outreach.'
const MARKER = 'https://dazl.invalid/owned-inbox-check'
const id24 = () => randomBytes(12).toString('hex')

interface InboxCheck { workspace: string; sender: string; draft?: string }
interface DraftRow { id: string; status: string; subject: string; body: string; words_rev: number }

export async function ownedInboxCheck(db: Database.Database, check: InboxCheck, deps: Pick<Deps, 'smtp' | 'master' | 'now' | 'baseUrl'> = {}) {
  const { workspace, draft } = check
  const sender = norm(check.sender), recipient = configuredTestInbox(process.env.OUTREACH_TEST_INBOX)
  if (!recipient || isInboxFixtureAddress(recipient)) throw new OutreachError('test_tenant_recipient')
  if (!EMAIL_RE.test(sender) || sender === recipient) throw new OutreachError('two_distinct_inboxes_required')
  const exclusiveRecipient = () => testRecipientApproved(db, workspace, recipient, { exclusive: true })
  const readsReplies = (connectionId: string) => {
    const imap = imapReadingMailbox(db, workspace)
    return imap?.id === connectionId && norm(imap.email) === sender
  }
  const ready = db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM organizations WHERE id = ? AND kind = 'personal'").get(workspace) ||
        !exclusiveRecipient()) throw new OutreachError('test_tenant_recipient')
    if (isSuppressed(db, workspace, recipient)) throw new OutreachError('suppressed')
    const via = sendingMailbox(db, workspace)
    if (via?.kind !== 'smtp' || norm(via.email) !== sender) throw new OutreachError('sender_changed')
    if (!readsReplies(via.connectionId)) throw new OutreachError('reading_not_enabled')

    const existing = db.prepare(`SELECT m.id, m.status, m.subject, m.body, m.words_rev FROM outreach_messages m
      JOIN leads l ON l.id = m.lead_id JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = m.tenant_id
      WHERE m.tenant_id = ? AND m.to_email = ? AND m.test = 1 AND l.source_kind = 'test' AND l.source_url = ?`)
      .get(workspace, recipient, MARKER) as DraftRow | undefined
    if (!draft) {
      if (existing) return { id: existing.id, status: existing.status }
      const job = id24(), lead = id24(), id = id24()
      db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, status) VALUES (?, ?, ?, 'test only', 'test only', 'running')")
        .run(job, workspace, LABEL)
      db.prepare("INSERT INTO leads (id, scan_job_id, company, contact, signal, source_url, source_kind) VALUES (?, ?, ?, ?, ?, ?, 'test')")
        .run(lead, job, LABEL, recipient, BODY, MARKER)
      db.prepare("UPDATE scan_jobs SET status = 'done', finished_at = unixepoch() WHERE id = ?").run(job)
      db.prepare('INSERT INTO outreach_messages (id, tenant_id, lead_id, to_email, subject, body, test) VALUES (?, ?, ?, ?, ?, ?, 1)')
        .run(id, workspace, lead, recipient, SUBJECT, BODY)
      auditAt(db, workspace, 'test_mode', 'owned inbox check draft', lead, id)
      return { id, status: 'draft' }
    }

    if (!existing || existing.id !== draft) throw new OutreachError('not_a_mailbox_check_draft')
    if (existing.subject !== SUBJECT || existing.body !== BODY) throw new OutreachError('draft_changed')
    if (existing.status !== 'draft' && existing.status !== 'approved') throw new OutreachError('not_a_draft')
    if (existing.status === 'draft') approve(db, workspace, existing.id)
    return { id: existing.id, status: 'approved', reviewedWords: existing.words_rev, connectionId: via.connectionId }
  }).immediate()
  const { connectionId } = ready
  if (connectionId === undefined) return ready
  const status = await sendMessage(db, workspace, ready.id, { ...deps, expectSender: sender, reviewedWords: ready.reviewedWords,
    mailboxCheck: {
      connectionId,
      recheck: () => !exclusiveRecipient() ? 'test_tenant_recipient' : !readsReplies(connectionId) ? 'reading_not_enabled' : null,
    },
  })
  return { id: ready.id, status }
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { workspace: { type: 'string' }, draft: { type: 'string' } } })
  const [action] = positionals
  const dbPath = process.env.DB_PATH, sender = process.env.OUTREACH_TEST_SENDER
  if (positionals.length !== 1 || !values.workspace || !sender || process.env.DATABASE_URL || !dbPath || !isAbsolute(dbPath) ||
      !(action === 'prepare' && values.draft === undefined || action === 'send' && /^[a-f0-9]{24}$/.test(values.draft ?? ''))) {
    throw new OutreachError('expected SQLite DB_PATH and OUTREACH_TEST_SENDER; use prepare --workspace ID or send --workspace ID --draft ID')
  }
  const db = new Database(dbPath, { fileMustExist: true })
  try {
    const result = await ownedInboxCheck(db, { workspace: values.workspace, sender, draft: values.draft })
    console.log(JSON.stringify({ draft: result.id, status: result.status }))
    if (result.status === 'uncertain') process.exitCode = 1
  } finally { db.close() }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try { await main() }
  catch (error) {
    console.error(error instanceof OutreachError ? error.code : 'owned_inbox_check_failed')
    process.exitCode = 1
  }
}
