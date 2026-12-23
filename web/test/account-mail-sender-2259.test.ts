// #2259 row 6: account mail must look like account mail. The fixture is the real 22 December sign-up confirmation that
// Gmail filed in Spam (headers kept with the DAZL-268 evidence, mail-headers.json): sent from the play-alert sender,
// plain text only, no Reply-To. Its sender, subject and wording are kept; the recipient and token are stand-ins.
// The raw wire format is asserted in account-mail-loopback-2324.test.ts, on its one SMTP listener.
import assert from 'node:assert/strict'
import test from 'node:test'
import { accountLinkMail } from '../lib/account-mail.ts'
import { createPasswordUser } from '../lib/auth-db.ts'
import { resolveUser } from '../lib/auth-google.ts'
import { requestEmailChange, requestReset, sendSignupNotice, sendVerification } from '../lib/email-ownership.ts'
import { bothEngines } from './helpers/engines.ts'
import { accountMailFrom, deliverAccountMail, sendSystemMail, setTransportForTests, type Transport } from '../lib/system-mail.ts'

const REAL = { from: 'dazl <leads@notify.dazl.ai>', to: 'owner@example.test', subject: 'Confirm your email for dazl' }
const TOKEN = 'a'.repeat(64)
const URL = `https://dazl.ai/verify#t=${TOKEN}`
const TEXT = `Welcome to dazl. Confirm this is your email address to finish creating your account:\n\n${URL}\n\nThe link works once, for up to 24 hours. If you did not create a dazl account, ignore this email.`

function withEnv<T>(vars: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const old = { ...process.env }
  for (const [k, v] of Object.entries(vars)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  return run().finally(() => { for (const k of Object.keys(vars)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k] } })
}
const prod = { SYSTEM_MAIL_SMTP_URL: 'smtp://fixture.invalid', SYSTEM_MAIL_FROM: REAL.from, ACCOUNT_MAIL_FROM: undefined, PUBLIC_BASE_URL: 'https://dazl.ai' }

test('#2259 the December 22 confirmation: account sender, support Reply-To, text unchanged, HTML with a button', async () => {
  const sent: Parameters<Transport>[0][] = []
  setTransportForTests(async m => { sent.push(m) })
  try {
    await withEnv(prod, async () => {
      assert.equal(await deliverAccountMail(accountLinkMail('u', 'verify', REAL.to, TOKEN)), 'accepted')
    })
  } finally { setTransportForTests(null) }
  assert.equal(sent.length, 1)
  const m = sent[0]!
  assert.equal(m.from, 'dazl <account@notify.dazl.ai>')
  assert.equal(m.replyTo, 'support@dazl.ai')
  assert.equal(m.to, REAL.to)
  assert.equal(m.subject, REAL.subject)
  assert.equal(m.text, TEXT)
  assert.ok(m.html)
  assert.match(m.html, /<a href="https:\/\/dazl\.ai\/verify#t=a{64}"[^>]*>Confirm email<\/a>/)
  assert.ok(m.html.includes(`>${URL}</a>`), 'the link is written out')
  assert.ok(m.html.includes('>dazl</p>'))
  assert.doesNotMatch(m.html, /<img|<script|src=|url\(|<link/i)
})

test('#2259 ACCOUNT_MAIL_FROM wins; a bare SYSTEM_MAIL_FROM gets the account local part', () => {
  assert.equal(accountMailFrom({ SYSTEM_MAIL_FROM: 'dazl <leads@notify.dazl.ai>', ACCOUNT_MAIL_FROM: 'dazl accounts <hello@dazl.ai>' }), 'dazl accounts <hello@dazl.ai>')
  assert.equal(accountMailFrom({ SYSTEM_MAIL_FROM: 'leads@notify.dazl.ai' }), 'dazl <account@notify.dazl.ai>')
  assert.equal(accountMailFrom({ SYSTEM_MAIL_FROM: '"dazl, inc" <leads@notify.dazl.ai>' }), '"dazl, inc" <account@notify.dazl.ai>')
  assert.equal(accountMailFrom({ SYSTEM_MAIL_FROM: 'dazl < leads@notify.dazl.ai >' }), 'dazl <account@notify.dazl.ai>')
  assert.equal(accountMailFrom({}), undefined)
})

test('#2259 play alerts and other non-account mail keep SYSTEM_MAIL_FROM, with no Reply-To or HTML', async () => {
  const sent: Parameters<Transport>[0][] = []
  setTransportForTests(async m => { sent.push(m) })
  try {
    await sendSystemMail(null as never, { userId: 'u', to: REAL.to, subject: '4 new leads', text: 'x' },
      { SYSTEM_MAIL_SMTP_URL: 'smtp://fixture.invalid', SYSTEM_MAIL_FROM: REAL.from })
  } finally { setTransportForTests(null) }
  assert.deepEqual(sent, [{ from: REAL.from, to: REAL.to, subject: '4 new leads', text: 'x' }])
})

test('#2259 account mail drops the provider error text, which can quote the link, and still rejects', async () => {
  setTransportForTests(async () => { throw Object.assign(new Error(`554 rejected message containing ${URL}`), { code: 'EENVELOPE', responseCode: 554, response: URL }) })
  try {
    await assert.rejects(
      sendSystemMail(null as never, accountLinkMail('u', 'verify', REAL.to, TOKEN), { SYSTEM_MAIL_SMTP_URL: 'smtp://fixture.invalid', SYSTEM_MAIL_FROM: REAL.from }),
      (error: Error & { code?: string; responseCode?: number }) => {
        assert.equal(error.message, 'Account mail handoff failed')
        assert.equal(error.cause, undefined)
        assert.equal(error.responseCode, 554)
        assert.equal(JSON.stringify(error).includes(TOKEN), false)
        return true
      })
  } finally { setTransportForTests(null) }
})

// Every message the app sends about an account, through its real caller, with both sender settings.
for (const own of [undefined, 'dazl accounts <hello@dazl.ai>']) {
  bothEngines(`#2259 every account message has the account sender, Reply-To and a button${own ? ' (ACCOUNT_MAIL_FROM set)' : ''}; a play alert keeps the system sender`, async ({ db }) => {
    const sent: Parameters<Transport>[0][] = []
    setTransportForTests(async m => { sent.push(m) })
    try {
      await withEnv({ ...prod, ACCOUNT_MAIL_FROM: own }, async () => {
        await createPasswordUser({ id: 'P', email: 'p@example.test', name: 'P', business_name: 'P', password_hash: 'h', salt: 's' }, db)
        const g = await resolveUser(db, { sub: 'g-1', email: 'g@example.test', name: 'G' })
        assert.ok('user_id' in g)
        await sendVerification(db, 'P')
        await requestReset(db, 'p@example.test')
        await requestReset(db, 'g@example.test')
        await sendSignupNotice(db, 'p@example.test')
        await sendSignupNotice(db, 'g@example.test')
        await requestEmailChange(db, 'P', 'new@example.test')
        await sendSystemMail(db, { userId: 'P', to: 'p@example.test', subject: '4 new leads', text: 'x' }, process.env)
      })
    } finally { setTransportForTests(null) }
    const alert = sent.pop()!
    assert.equal(alert.from, REAL.from)
    assert.equal(alert.replyTo, undefined)
    assert.equal(alert.html, undefined)
    const button = (m: Parameters<Transport>[0]) => /<a href="([^"]+)"[^>]*>([^<]+)<\/a>/.exec(m.html ?? '')?.slice(1)
    // [subject, recipient, button label, path of the button's link]
    const expected: [string, string, string, RegExp, RegExp][] = [
      ['Confirm your email for dazl', 'p@example.test', 'Confirm email', /^https:\/\/dazl\.ai\/verify#t=[a-f0-9]{64}$/, /expires in 24 hours/],
      ['Reset your dazl password', 'p@example.test', 'Reset password', /^https:\/\/dazl\.ai\/reset#t=[a-f0-9]{64}$/, /expires in 30 minutes/],
      ['Signing in to dazl', 'g@example.test', 'Continue with Google', /^https:\/\/dazl\.ai\/sign-in$/, /no password to reset/],
      ['Someone tried to sign up to dazl with your email', 'p@example.test', 'Sign in', /^https:\/\/dazl\.ai\/sign-in$/, /reset your password at https:\/\/dazl\.ai\/reset, and if not, ignore/],
      ['Someone tried to sign up to dazl with your email', 'g@example.test', 'Sign in', /^https:\/\/dazl\.ai\/sign-in$/, /sign in with Google, and if not, ignore/],
      ['Confirm your new email for dazl', 'new@example.test', 'Confirm email', /^https:\/\/dazl\.ai\/verify#t=[a-f0-9]{64}$/, /for 24 hours; if you did not ask for this, ignore/],
      ['Your dazl email is being changed', 'p@example.test', 'Reset password', /^https:\/\/dazl\.ai\/reset$/, /sign out other devices in Settings/]]
    assert.equal(sent.length, expected.length)
    for (const m of sent) {
      assert.equal(m.from, own ?? 'dazl <account@notify.dazl.ai>')
      assert.equal(m.replyTo, 'support@dazl.ai')
      assert.ok(m.html?.includes('>dazl</p>'), m.subject)
    }
    for (const [subject, to, label, href, warning] of expected) {
      const m = sent.find(x => x.subject === subject && x.to === to)
      assert.ok(m, `${subject} to ${to}`)
      const [url = '', text = ''] = button(m) ?? []
      assert.equal(text, label, subject)
      assert.match(url, href, subject)
      assert.ok(m.text.includes(url), `${subject}: the button link is in the plain text`)
      // sign-up and reset use the account-link layout (#2254); the other five use the one-sentence notice layout
      const linkLayout = subject === 'Confirm your email for dazl' || subject === 'Reset your dazl password'
      if (!linkLayout) assert.equal(m.html!.split(url).length - 1, 2, `${subject}: the link is the button and written out once`)
      if (!linkLayout) {
        const summary = /<\/p><p style="[^"]*">([^<]+)<\/p><p style="[^"]*"><a /.exec(m.html!)?.[1] ?? ''
        assert.match(summary, /^[A-Z][^]*\.$/, `${subject}: the summary ends with its one full stop`)
        assert.doesNotMatch(summary, /[.!?]\s+[A-Za-z]/, `${subject}: the summary is one sentence`)
      }
      assert.match(m.html!, warning, subject)
    }
  })
}
