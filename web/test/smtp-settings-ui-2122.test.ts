import { codeText } from '../lib/plain-codes.ts'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')

test('Settings mounts SMTP alongside Gmail, and the form posts an app password without echoing it', () => {
  const page = read('../app/app/settings/page.tsx')
  // SMTP is the way to send during the beta (Gmail sending waits for Google's review), so it comes first in the email section.
  assert.match(page, /id="h-email"[\s\S]*?<SmtpForm \/>[\s\S]*?<GmailPanel \/>/)
  const form = read('../app/app/settings/email/smtp-form.tsx')
  assert.match(form, /type="password"/)
  assert.match(form, /fetch\('\/api\/settings\/smtp', \{[\s\S]*?method: 'PUT'/)
  assert.match(form, /setPassword\(''\)/)
  assert.doesNotMatch(form, /localStorage|sessionStorage/)
})

test('SMTP Settings loads status and disconnects only the displayed connection', () => {
  const form = read('../app/app/settings/email/smtp-form.tsx')
  assert.match(form, /fetch\('\/api\/settings\/smtp', \{ cache: 'no-store'/)
  assert.match(form, /method: 'DELETE'[\s\S]*?JSON\.stringify\(\{ id: mailbox\.id \}\)/)
  assert.match(form, /Disconnect mailbox/)
  assert.match(form, /response\.status === 409[\s\S]*?loadMailbox/)
})

test('#2122 the form offers the incoming server, shows how reading went in plain words, and turns reading on through the read consent', () => {
  const form = read('../app/app/settings/email/smtp-form.tsx')
  assert.match(form, /<label className="block mb-1" htmlFor="smtp-incoming">Incoming mail server \(optional\)<\/label>/)
  assert.match(form, /id="smtp-incoming" aria-describedby="smtp-incoming-help" name="imapHost"/)
  assert.match(form, /imapHost: fields\.get\('imapHost'\)/)
  // the consent is the workspace's one read consent: its text and version come from the server and are sent back with it
  assert.match(form, /fetch\('\/api\/outreach\/replies', \{ cache: 'no-store'/)
  assert.match(form, /consent\.text\.map/)
  assert.match(form, /performReplyAction\(fetch, action, consent\?\.version\)/)
  assert.match(form, /onClick=\{\(\) => reading\('consent'\)\}[^>]*>Turn on reply reading</)
  assert.match(form, /onClick=\{\(\) => reading\('revoke'\)\}[^>]*>Stop reading replies</)
  // a stored failure reason is never printed: each becomes a sentence, announced as a status
  assert.match(form, /<p role="status">\{readingLine\(incoming, consent\)\}<\/p>/)
  assert.doesNotMatch(form, /\{incoming\.state\}/)
  assert.match(form, /never marks, moves or deletes/)
})

test('#2122 the saved incoming server is shown and kept on a re-save, removing it is its own button, and the Inbox says when reading is failing', () => {
  const form = read('../app/app/settings/email/smtp-form.tsx')
  assert.match(form, /name="imapHost"[^>]*defaultValue=\{incoming\?\.host \?\? ''\}/)
  assert.match(form, /key=\{incoming\?\.host \?\? ''\}/) // the field follows the saved value when it changes
  assert.match(form, /JSON\.stringify\(\{ id: mailbox\.id, part: 'incoming' \}\)/)
  assert.match(form, />Remove incoming server</)
  assert.match(form, /reads replies that arrive after you turn this on/)
  assert.match(form, /imapProblemLine\(incoming\.state\)/)
  const inbox = read('../app/app/inbox/inbox-client.tsx')
  assert.match(inbox, /\{i\.reading_problem && <p[^>]*role="status"[^>]*data-testid="reading-problem"[^>]*>\{i\.reading_problem\}/)
  assert.match(inbox, /nullableText\(v\.reading_problem \?\? null\)/)
  assert.match(inbox, /\{i\.reading_notice && <p[^>]*role="status"[^>]*data-testid="reading-notice"[^>]*>\{i\.reading_notice\}/)
})

test('#1708 a sequence from an app-password mailbox that is not read is refused in a plain sentence that says what to turn on', () => {
  const src = read('../app/app/outreach/sequences-client.tsx')
  const m = /const MAILBOX_READING_OFF = '([^']+)'/.exec(src)
  assert.ok(m)
  assert.match(m[1], /Turn on reply reading for your mailbox in Settings/)
  assert.doesNotMatch(m[1], /imap|smtp|gmail|_/i)
  assert.match(src, /mailbox_reading_off: MAILBOX_READING_OFF/)
  assert.match(src, /g\.id==='mailbox_reading'&&!g\.ok\)&&<p[^>]*>\{MAILBOX_READING_OFF\}/)
  // a set stopped before #1708 reads in words too, and no longer says that Gmail is needed
  assert.match(src, /\$\{codeText\(reason\)\}/)
  assert.equal(codeText('followups_need_google'), 'Stopped when follow-ups could only be sent through Gmail')
})
