// Review of #2409 (CodeRabbit), the mailbox settings. The incoming server saved for one address is never signed in to with
// another mailbox's password unless the person typed it for that address (a real store); and the reply-reading status the
// form and the Replies panel show stays current and never says "off" when it could not be confirmed (source checks, as
// smtp-settings-ui-2122 does for this form).
import { test } from "node:test"
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import Database from "better-sqlite3"
import { sqliteDb } from "../lib/db/client.ts"
import * as store from "../lib/email/smtp-store.ts"

const read = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8")
const master = randomBytes(32)
const A = { host: "smtp.mailhost.example", port: 465, username: "pat@acme.example", password: "pw", imap: { host: "imap.mailhost.example", port: 993 } }

test("an incoming server saved for one address, left in the form for another: named, so nothing signs in there", async () => {
  const carried = (store as Record<string, unknown>).carriedIncoming as ((...a: unknown[]) => Promise<string | null>) | undefined
  assert.ok(carried, "carriedIncoming exists")
  const raw = new Database(":memory:"); raw.exec("CREATE TABLE users (id TEXT PRIMARY KEY); INSERT INTO users VALUES (\x27W\x27)"); store.migrateSmtpMailboxes(raw)
  const db = sqliteDb(raw)
  assert.equal(await carried(db, "W", "sam@other.example", "imap.mailhost.example"), null, "nothing saved yet")
  await store.saveSmtpMailbox(db, "W", A, master)
  assert.equal(await carried(db, "W", "sam@other.example", "IMAP.mailhost.example "), "pat@acme.example", "another address, the saved server")
  assert.equal(await carried(db, "W", "Pat@Acme.example", "imap.mailhost.example"), null, "the same address: a password rotation")
  assert.equal(await carried(db, "W", "sam@other.example", "imap.otherhost.example"), null, "another server, typed")
})

test("the route refuses a carried server before any sign-in, unless the field was typed; the form says which", () => {
  const connect = read("../lib/email/connect-mailbox.ts"), form = read("../app/app/settings/email/smtp-form.tsx")
  assert.match(read("../app/api/settings/smtp/route.ts"), /connectMailbox\(/)
  const guard = connect.indexOf("carriedIncoming(")
  assert.ok(guard > 0 && guard < connect.indexOf("verifySmtpMailbox(") && guard < connect.indexOf("verifyImapMailbox("))
  assert.match(connect, /imapHostConfirmed !== true/)
  assert.match(form, /name="imapHost"[^>]*onChange=\{event => \{/)
  assert.match(form, /setConfirmation\(username instanceof HTMLInputElement && username\.value && input\.value\s+\? \{ username: username\.value, host: input\.value, snapshot: loaded \} : null\)/)
  assert.ok(form.includes("imapHostConfirmed: confirmation?.snapshot === loaded && confirmation.username === fields.get('username') &&"))
  assert.ok(form.includes("confirmation.host === fields.get('imapHost')"))
  assert.match(form, /name="username"[^>]*onChange=\{\(\) => setConfirmation\(null\)/)
  assert.match(form, /incoming_server_from_other_mailbox/)
})

test("the form follows reply-reading changes made elsewhere, tells the others after a save or a disconnect, and a failed reload is not off", () => {
  const form = read("../app/app/settings/email/smtp-form.tsx")
  assert.match(form, /addEventListener\(\x27reply-reading-updated\x27/)
  assert.match(form, /n !== latest/, "an older load never replaces a newer one")
  for (const said of ["Mailbox connected.", "Mailbox disconnected."]) {
    const at = form.indexOf(`setStatus(\x27${said}\x27)`)
    assert.ok(at > 0 && form.slice(at, at + 160).includes("dispatchEvent(new Event(\x27reply-reading-updated\x27))"), said)
  }
  assert.doesNotMatch(form, /\.catch\(\(\) => \(\{ mailbox: result\.mailbox, incoming: result\.imap \?\? null, consent: null \}\)\)/)
  assert.match(form, /unknown \? UNKNOWN_LINE : readingLine/)
})

test("the Replies panel lets whoever may change reply reading turn it on and off when replies come from the own mailbox", () => {
  const panel = read("../app/app/settings/replies-panel.tsx")
  const own = panel.slice(panel.indexOf("state === \x27own_mailbox\x27"), panel.indexOf("state === \x27needs_reconnect\x27"))
  assert.match(own, /act\(\x27revoke\x27\)/)
  assert.match(own, /act\(\x27consent\x27, i\.consent\.version\)/)
})
