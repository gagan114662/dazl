import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { mailCheck, mailCheckSettled, resetMailCheck, smtpVerify } from '../lib/ops/launch-checks.ts'

// Real loopback SMTP transport, never an outside server. A healthy server makes
// an unintended connection visible instead of hiding it behind a network refusal.
test('#1089 SMTP probing is off by default: a configured relay receives zero connections', async () => {
  const sockets = new Set<net.Socket>()
  let connections = 0
  let mailTransactions = 0
  const server = net.createServer(socket => {
    connections++
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.write('220 local-fixture ESMTP\r\n')
    socket.on('data', data => {
      const command = String(data).trim().toUpperCase()
      if (command.startsWith('MAIL FROM') || command.startsWith('RCPT TO')) mailTransactions++
      if (command.startsWith('EHLO') || command.startsWith('HELO')) socket.write('250-local-fixture\r\n250 OK\r\n')
      else if (command.startsWith('QUIT')) { socket.write('221 bye\r\n'); socket.end() }
      else socket.write('250 OK\r\n')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as net.AddressInfo).port
  try {
    for (const flag of [undefined, '', '0', 'false', 'true', 'yes', '01', ' 1', '1 ']) {
      resetMailCheck()
      const env = { SYSTEM_MAIL_FROM: 'fixture@example.test', SYSTEM_MAIL_SMTP_URL: `smtp://127.0.0.1:${port}`, DAZL_SMTP_PROBE_ENABLED: flag }
      const result = mailCheck(env)
      await mailCheckSettled()
      assert.equal(connections, 0, `flag ${JSON.stringify(flag)} must not connect just because a relay is configured`)
      await assert.rejects(smtpVerify(env.SYSTEM_MAIL_SMTP_URL, 1000, env), /smtp_probe_disabled/)
      assert.equal(connections, 0, 'direct verifier cannot bypass off switch')
      assert.equal(mailTransactions, 0)
      assert.deepEqual(result, { ok: true, skipped: 'smtp_probe_disabled', port })
      let injectedCalls = 0
      for (let i = 0; i < 50; i++) mailCheck(env, { verify: async () => { injectedCalls++ } })
      await mailCheckSettled()
      assert.equal(injectedCalls, 0, 'an injected verification transport cannot bypass off switch')
    }
    // Positive control: same real local server, no credential or provider stub.
    // Proves the zero-connection result was not an unreachable/suppressed socket.
    const enabled = { SYSTEM_MAIL_FROM: 'fixture@example.test', SYSTEM_MAIL_SMTP_URL: `smtp://127.0.0.1:${port}`, DAZL_SMTP_PROBE_ENABLED: '1' }
    mailCheck(enabled)
    await mailCheckSettled()
    assert.equal(connections, 1, 'explicit opt-in permits the existing SMTP verification')
    assert.equal(mailTransactions, 0, 'even enabled verification never starts a recipient mail transaction')
    assert.equal(mailCheck(enabled).ok, true)
    assert.deepEqual(mailCheck({ ...enabled, DAZL_SMTP_PROBE_ENABLED: '0' }), { ok: true, skipped: 'smtp_probe_disabled', port }, 'turning off never reuses cached verification as a fresh check')
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    resetMailCheck()
  }
})
