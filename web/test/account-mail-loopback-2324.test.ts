// A real SMTP exchange, confined to the test process. This listener never
// relays a message, opens an outbound connection or writes a link to disk.
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import assert from 'node:assert/strict'
import { bothEngines } from './helpers/engines.ts'
import { createPasswordUser } from '../lib/auth-db.ts'
import { verifyEmail } from '../lib/email-ownership.ts'
import { outboxReadiness } from '../lib/system-mail.ts'
import { retryAccountMail } from '../lib/account-mail.ts'

bothEngines('#2324 real SMTP refusal, restart, one accepted verification and no repeat delivery', async ({ db }) => {
  const old = { ...process.env }, connections = new Set<Socket>()
  let attempts = 0, accepted = 0, bearer = '', wire = ''
  const server = createServer(socket => {
    connections.add(socket)
    socket.on('close', () => connections.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(5000, () => socket.destroy())
    socket.write('220 local.example.test\r\n')
    let input = '', data = false, message = ''
    socket.on('data', chunk => {
      input += chunk.toString()
      while (input.includes('\r\n')) {
        const end = input.indexOf('\r\n'), line = input.slice(0, end)
        input = input.slice(end + 2)
        if (data) {
          if (line !== '.') { /* the client doubles a leading dot */ message += (line.startsWith('.') ? line.slice(1) : line) + '\r\n'; continue }
          data = false
          attempts++
          if (attempts === 1) { socket.write('451 temporarily unavailable\r\n'); continue }
          const decoded = message.replace(/=\r\n/g, '').replace(/=3D/ig, '=')
          wire = message
          bearer = /\/verify#t=([a-f0-9]{64})/.exec(decoded)?.[1] ?? ''
          accepted++
          socket.write('250 accepted\r\n')
        } else if (/^(EHLO|HELO) /i.test(line)) socket.write('250 local.example.test\r\n')
        else if (/^MAIL FROM:<account@example.test>/i.test(line)) socket.write('250 ok\r\n')
        else if (/^RCPT TO:<owner@example\.test>/i.test(line)) socket.write('250 ok\r\n')
        else if (line === 'DATA') { message = ''; data = true; socket.write('354 continue\r\n') }
        else if (line === 'QUIT') socket.end('221 bye\r\n')
        else socket.write('550 rejected\r\n')
      }
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    process.env.SYSTEM_MAIL_SMTP_URL = 'smtp://127.0.0.1:' + address.port
    process.env.SYSTEM_MAIL_FROM = 'dazl <sender@example.test>'
    delete process.env.ACCOUNT_MAIL_FROM
    process.env.PUBLIC_BASE_URL = 'https://local.example.test'
    const user = { id: 'loopback', email: 'owner@example.test', name: 'Fixture', business_name: 'Local',
      password_hash: 'old', salt: 'old', requireConfirmation: true, confirmationId: 'verification' }
    assert.equal(await createPasswordUser(user, db), 'created')
    const row = await db.get<{ created_at: number }>('SELECT created_at FROM email_tokens WHERE id = ?', [user.confirmationId])
    assert.ok(row)
    const at = Number(row.created_at)
    const tick = (delay: number) => retryAccountMail(db, { now: at + delay })
    await tick(0)
    assert.equal(attempts, 1)
    assert.equal(accepted, 0)
    await tick(59)
    assert.equal(attempts, 1)
    const late = await outboxReadiness(db, at + 301)
    assert.deepEqual(late.recovery, { stale: true, pending: 1, oldest_age_s: 301 })
    await Promise.all([tick(302), tick(302)])
    await tick(620)
    assert.equal(attempts, 2)
    assert.equal(accepted, 1)
    assert.equal(bearer.length, 64)
    // #2259: the message on the wire is account mail: account sender, support Reply-To, text and HTML in their own parts
    const [head = '', ...rest] = wire.split('\r\n\r\n')
    const fields = head.replace(/\r\n[ \t]+/g, ' ')
    assert.match(fields, /^From: dazl <account@example\.test>$/m)
    assert.match(fields, /^Reply-To: support@dazl\.ai$/m)
    const boundary = /^Content-Type: multipart\/alternative; boundary="?([^";\r\n]+)"?/m.exec(fields)?.[1]
    assert.ok(boundary, 'multipart/alternative')
    const parts = rest.join('\r\n\r\n').split(`--${boundary}`).slice(1, -1).map(part => {
      const [h = '', ...b] = part.replace(/^\r\n/, '').split('\r\n\r\n')
      const raw = b.join('\r\n\r\n').replace(/\r\n$/, '')
      const body = /Content-Transfer-Encoding: base64/i.test(h) ? Buffer.from(raw, 'base64').toString()
        : /Content-Transfer-Encoding: quoted-printable/i.test(h) ? raw.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_, x: string) => String.fromCharCode(parseInt(x, 16))) : raw
      return { type: /Content-Type: ([^;\r\n]+)/i.exec(h)?.[1], body }
    })
    assert.deepEqual(parts.map(x => x.type), ['text/plain', 'text/html'])
    assert.equal(parts[0]!.body.replace(/\r\n/g, '\n'), `Welcome to dazl. Confirm this is your email address to finish creating your account:\n\nhttps://local.example.test/verify#t=${bearer}\n\nThe link works once, for up to 24 hours. If you did not create a dazl account, ignore this email.`)
    assert.match(parts[1]!.body, new RegExp(`<a href="https://local\\.example\\.test/verify#t=${bearer}"[^>]*>Confirm email</a>`))
    assert.doesNotMatch(parts[1]!.body, /<img|<script|src=/i)
    assert.equal(JSON.stringify(await db.all('SELECT * FROM email_tokens')).includes(bearer), false)
    assert.deepEqual(await db.all('SELECT * FROM system_mail_outbox'), [])
    assert.equal((await outboxReadiness(db, at + 620)).recovery, undefined)
    assert.equal(await verifyEmail(db, bearer, at + 621), true)
    assert.equal(await verifyEmail(db, bearer, at + 622), false)
  } finally {
    for (const name of ['SYSTEM_MAIL_SMTP_URL', 'SYSTEM_MAIL_FROM', 'ACCOUNT_MAIL_FROM', 'PUBLIC_BASE_URL']) {
      if (old[name] === undefined) delete process.env[name]
      else process.env[name] = old[name]
    }
    for (const socket of connections) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
