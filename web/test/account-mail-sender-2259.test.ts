// #2259 row 6: account mail must look like account mail. The fixture is the real 22 December sign-up confirmation that
// Gmail filed in Spam (headers kept with the DAZL-268 evidence, mail-headers.json): sent from the play-alert sender,
// plain text only, no Reply-To.
import { once } from 'node:events'
import { createServer } from 'node:net'
import assert from 'node:assert/strict'
import test from 'node:test'
import { accountLinkMail } from '../lib/account-mail.ts'
import { accountMailFrom, deliverAccountMail, sendSystemMail, setTransportForTests, type Transport } from '../lib/system-mail.ts'

const REAL = { from: 'dazl <leads@notify.dazl.ai>', to: 'testdazl681+dazl221signup@gmail.com', subject: 'Confirm your email for dazl' }
const TOKEN = 'a'.repeat(64)
const URL = `https://dazl.ai/verify#t=${TOKEN}`
const TEXT = `Confirm this is your email address for dazl:\n\n${URL}\n\nThe link works once, for up to 24 hours. If you did not create a dazl account, ignore this email.`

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
  assert.ok(m.html.includes(`copy this link into your browser:<br>${URL}`))
  assert.ok(m.html.includes('>dazl</p>'))
  assert.doesNotMatch(m.html, /<img|<script|src=|url\(|<link/i)
})

test('#2259 ACCOUNT_MAIL_FROM wins; a bare SYSTEM_MAIL_FROM gets the account local part', () => {
  assert.equal(accountMailFrom({ SYSTEM_MAIL_FROM: 'dazl <leads@notify.dazl.ai>', ACCOUNT_MAIL_FROM: 'dazl accounts <hello@dazl.ai>' }), 'dazl accounts <hello@dazl.ai>')
  assert.equal(accountMailFrom({ SYSTEM_MAIL_FROM: 'leads@notify.dazl.ai' }), 'account@notify.dazl.ai')
  assert.equal(accountMailFrom({ SYSTEM_MAIL_FROM: '"dazl, inc" <leads@notify.dazl.ai>' }), '"dazl, inc" <account@notify.dazl.ai>')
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

test('#2259 over real SMTP the raw message is multipart/alternative with both parts and no remote content', async () => {
  let raw = ''
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy())
    socket.write('220 loopback.test\r\n')
    let input = '', data = false
    socket.on('data', chunk => {
      input += chunk.toString()
      while (input.includes('\r\n')) {
        const i = input.indexOf('\r\n'), line = input.slice(0, i)
        input = input.slice(i + 2)
        if (data) { if (line === '.') { data = false; socket.write('250 accepted\r\n') } else raw += line + '\r\n'; continue }
        if (/^(EHLO|HELO) /i.test(line)) socket.write('250 loopback.test\r\n')
        else if (/^(MAIL FROM|RCPT TO):/i.test(line)) socket.write('250 ok\r\n')
        else if (line === 'DATA') { data = true; socket.write('354 go\r\n') }
        else if (line === 'QUIT') socket.end('221 bye\r\n')
        else socket.write('550 no\r\n')
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    await withEnv({ ...prod, SYSTEM_MAIL_SMTP_URL: `smtp://127.0.0.1:${address.port}` }, async () => {
      assert.equal(await deliverAccountMail(accountLinkMail('u', 'verify', REAL.to, TOKEN)), 'accepted')
    })
  } finally { server.close() }
  const [head = '', ...rest] = raw.split('\r\n\r\n')
  const unfolded = head.replace(/\r\n[ \t]+/g, ' ')
  assert.match(unfolded, /^From: dazl <account@notify\.dazl\.ai>$/m)
  assert.match(unfolded, /^Reply-To: support@dazl\.ai$/m)
  assert.match(unfolded, /^Content-Type: multipart\/alternative;/m)
  const body = rest.join('\r\n\r\n').replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
  assert.match(body, /Content-Type: text\/plain/)
  assert.match(body, /Content-Type: text\/html/)
  assert.ok(body.includes(TEXT.split('\n\n')[0]!))
  assert.ok(body.includes(`href="${URL}"`))
  assert.doesNotMatch(body, /<img|<script|src=/i)
})
