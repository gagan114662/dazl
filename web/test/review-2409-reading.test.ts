// Review of #2409 (CodeRabbit): with Gmail reading on, the workspace's IMAP mailbox is read too (syncMailboxReplies), and its
// failure holds scheduled sends. The Inbox says so, while still naming the Gmail account it shows. Isolated in-memory store.
import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import Database from "better-sqlite3"
import { migrateScan } from "../lib/scan/store.ts"
import { migrateOutreach } from "../lib/outreach/store.ts"
import { migrateConnectors } from "../lib/connectors/store.ts"
import { migrateAutopilot } from "../lib/outreach/autopilot.ts"
import { migrateLedger } from "../lib/outreach/ledger.ts"
import { migrateReplies, acceptReadConsent } from "../lib/outreach/replies.ts"
import { migrateSequences } from "../lib/outreach/sequences.ts"
import { sqliteDb } from "../lib/db/client.ts"
import { migrateSmtpMailboxes, saveSmtpMailbox } from "../lib/email/smtp-store.ts"
import { imapProblemLine, imapUnreadableLine } from "../lib/email/imap-state-copy.ts"
import { readingState } from "../lib/outreach/reply-reading.ts"
import { completeOAuth, startOAuth, GMAIL_READ_SCOPE } from "../lib/gmail/oauth.ts"

const NOW = 1_800_000_000, master = randomBytes(32)
const env = { GOOGLE_CLIENT_ID: "client", GOOGLE_CLIENT_SECRET: "secret", PUBLIC_BASE_URL: "https://app.test" }
const MAILBOX = { host: "smtp.mailhost.example", port: 465, username: "pat@acme.example", password: "pw", imap: { host: "imap.mailhost.example", port: 993 } }
async function workspace(imap: boolean) {
  const db = new Database(":memory:")
  migrateScan(db); migrateOutreach(db); migrateConnectors(db); migrateAutopilot(db); migrateLedger(db); migrateReplies(db); migrateSequences(db)
  db.exec("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY); INSERT OR IGNORE INTO users (id) VALUES (\x27A\x27)")
  migrateSmtpMailboxes(db)
  if (imap) await saveSmtpMailbox(sqliteDb(db), "A", MAILBOX, master)
  const state = new URL(startOAuth(db, "A", { env, now: NOW })).searchParams.get("state")!
  await completeOAuth(db, "A", "c", state, { env, master, now: NOW, fetchImpl: (async () => new Response(JSON.stringify({ refresh_token: "t", scope: `https://www.googleapis.com/auth/gmail.send ${GMAIL_READ_SCOPE}`, id_token: "x." + Buffer.from(JSON.stringify({ email: "pat@gmail.example", email_verified: true })).toString("base64url") + ".y" }))) as typeof fetch })
  acceptReadConsent(db, "A")
  return db
}
const imapState = (db: Database.Database, s: string | null) => db.prepare("UPDATE mailbox_connections SET imap_state = ?, imap_state_at = ? WHERE tenant_id = \x27A\x27").run(s, NOW)

test("Gmail and IMAP both read: an IMAP failure is told, and its recovery clears it; the account shown stays Gmail", async () => {
  const db = await workspace(true)
  assert.ok(imapProblemLine("auth"), "a failing state has a sentence")
  imapState(db, "auth")
  const failing = await readingState(sqliteDb(db), "A", NOW)
  assert.equal(failing.reading_problem, imapProblemLine("auth"))
  assert.equal(failing.account, "pat@gmail.example")
  imapState(db, "ok")
  assert.equal((await readingState(sqliteDb(db), "A", NOW)).reading_problem, null)
})
test("CONTROL: Gmail alone, as before", async () => {
  const db = await workspace(false)
  assert.deepEqual(await readingState(sqliteDb(db), "A", NOW), { consent_accepted: true, read_granted: true, account: "pat@gmail.example", reading_problem: null, reading_notice: null })
})


test("an unreadable-mail notice belongs only to the app-password mailbox connected now", async () => {
  const db = await workspace(true)
  const note = db.prepare("INSERT INTO autopilot_audit (id, tenant_id, message_id, action, detail, created_at) VALUES (?, 'A', ?, 'imap_message_unreadable', 'one message was too large', ?)")
  note.run("old-mailbox-note", "old@acme.example", NOW - 60)
  note.run("current-mailbox-note", MAILBOX.username.toLowerCase(), NOW - 30)
  assert.equal((await readingState(sqliteDb(db), "A", NOW)).reading_notice, imapUnreadableLine(1))
  db.prepare("DELETE FROM autopilot_audit WHERE id = 'current-mailbox-note'").run()
  assert.equal((await readingState(sqliteDb(db), "A", NOW)).reading_notice, null, "an old mailbox's note is not shown after a replacement")
})
