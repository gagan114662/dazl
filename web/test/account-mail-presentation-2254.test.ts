// #2254: account confirmation is the first activation step. Keep it recognisable, useful without
// images, and equivalent in plain-text clients. This is a pure rendering check: no SMTP delivery.
import test from 'node:test'
import assert from 'node:assert/strict'
import { accountLinkMail } from '../lib/account-mail.ts'
import { systemMailSender } from '../lib/system-mail.ts'

test('#2254 account mail identifies dazl and offers one matching action in HTML and text', () => {
  const token = 'a'.repeat(64)
  const mail = accountLinkMail('owner-1', 'verify', 'new@example.test', token)
  const link = `https://dazl.ai/verify#t=${token}`
  assert.equal(mail.subject, 'Confirm your email for dazl')
  assert.match(mail.text, /Welcome to dazl/)
  assert.equal(mail.text.split(link).length - 1, 1)
  assert.ok(mail.html)
  assert.match(mail.html, /<h1[^>]*>Confirm your email<\/h1>/)
  assert.match(mail.html, />Confirm email<\/a>/)
  assert.equal(mail.html!.split(link).length - 1, 3, 'the button, the fallback link and its visible address')
  assert.doesNotMatch(mail.html!, /<img\b|tracking|display\s*:\s*none/i)
})

test('#2254 a bare configured mailbox is presented as dazl without changing its address', () => {
  assert.equal(systemMailSender('leads@notify.dazl.ai'), 'dazl <leads@notify.dazl.ai>')
  assert.equal(systemMailSender('  dazl accounts <accounts@notify.dazl.ai>  '), 'dazl accounts <accounts@notify.dazl.ai>')
})
