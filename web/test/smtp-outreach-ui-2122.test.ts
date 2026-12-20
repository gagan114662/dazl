// #2122: the Outreach page names the mailbox a Send goes out from, reads a connected SMTP mailbox as ready to send, and
// shows plain words, never a raw code. Source checks; the routes and the send path are covered in smtp-send-2122.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('the settings read carries the mailbox a Send would use, never a credential', () => {
  const route = read('../app/api/outreach/settings/route.ts')
  assert.match(route, /mailbox: readyMailbox\(db, user\.tenantId\)/)
  const mailbox = read('../lib/outreach/mailbox.ts')
  const ready = mailbox.slice(mailbox.indexOf('export function readyMailbox'), mailbox.indexOf('export function smtpCredentials'))
  assert.match(ready, /\{ kind: m\.kind, email: m\.email \}/, 'only the kind and the address leave the server')
  assert.doesNotMatch(ready, /password|ciphertext|connectionId: /)
})

test('the Send button says which mailbox it sends from', () => {
  const page = read('../app/app/outreach/outreach-client.tsx')
  const line = page.split('\n').find(l => l.includes('>Send now</button>'))
  assert.ok(line)
  assert.match(line, /\{sendingFrom && <span[^>]*>from \{sendingFrom\}<\/span>\}/)
  assert.match(page, /setSendingFrom\(typeof sj\.mailbox\?\.email === 'string' \? sj\.mailbox\.email : null\)/)
})

test('with its own mailbox connected the page reads ready, and never shows the Gmail reconnect banner', () => {
  const readiness = read('../app/app/outreach/send-readiness.tsx')
  assert.match(readiness, /if \(\(gmailOk \|\| smtpOk\) && senderOk\)/)
  assert.match(readiness, /Ready to send from \{gmailOk \? s\.gmail!\.email : s\.mailbox!\.email\}/)
  assert.match(readiness, /Replies come to your own inbox\. dazl does not read them unless you turn on reply reading in Settings\./)
  assert.match(readiness, />Connect your mailbox in Settings<\/a>/)
  const page = read('../app/app/outreach/outreach-client.tsx')
  assert.match(page, /const gmailDownFor = \(sj: Mailboxes\) => sj\.mailbox\?\.kind !== 'smtp' && gmailReconnectNotice\(sj\.gmail\?\.status\)/)
})

test('send errors from the mailbox read as plain words, and the status line shows no raw code', () => {
  const page = read('../app/app/outreach/outreach-client.tsx')
  for (const code of ['smtp_sign_in_failed', 'smtp_rejected', 'smtp_unavailable', 'sender_changed', 'reply_sync_stale', 'gmail_not_connected']) {
    assert.match(page, new RegExp(`  ${code}: '[^']+',`), `${code} has plain words`)
  }
  assert.doesNotMatch(page, /\(\$\{m\.error\}\)/, 'the error code itself is never printed')
  assert.match(page, /\{ERR\[m\.error\] \?\? 'The last try did not go through\.'\}/)
})

test('the mailbox form is plain and its controls are touch-sized', () => {
  const form = read('../app/app/settings/email/smtp-form.tsx')
  assert.match(form, />Send from your own mailbox</)
  assert.match(form, /name="username" type="email"/)
  assert.match(form, /const field = '[^']*min-h-11'/)
  assert.match(form, /className="btn-primary self-start"/)
  assert.match(form, /className="btn-ghost">Disconnect mailbox/)
  assert.doesNotMatch(form, /STARTTLS|Mailbox username/)
})
