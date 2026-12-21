// Runs the production IMAP connection (the real TLS dial, not an injected wire) against a loopback TLS server that this
// file starts. Started as a child process because the trusted certificate can only be given when Node starts.
// argv: certificate file, key file. Prints one JSON line: how the sign-in ended and what the server was sent.
import { readFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:tls'
import { dialTls, openImap, ImapError } from '../../lib/email/imap-client.ts'

const [certFile, keyFile] = process.argv.slice(2)
const commands: string[] = []
const server = createServer({ cert: readFileSync(certFile), key: readFileSync(keyFile) }, socket => {
  socket.on('error', () => {})
  socket.write('* OK ready\r\n')
  let buffered = ''
  socket.on('data', chunk => {
    buffered += chunk.toString('latin1')
    for (let at = buffered.indexOf('\r\n'); at >= 0; at = buffered.indexOf('\r\n')) {
      const [tag, ...rest] = buffered.slice(0, at).split(' ')
      buffered = buffered.slice(at + 2)
      commands.push(rest.join(' '))
      if (rest[0] === 'EXAMINE') socket.write('* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT 4] ok\r\n')
      socket.write(`${tag} OK done\r\n`)
    }
  })
})
server.on('tlsClientError', () => {})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const port = (server.address() as { port: number }).port
let result: unknown
try {
  // The name lookup and port rule run as in production; only the approved address is swapped for the loopback server.
  const session = await openImap({ host: 'imap.mailhost.example', port: 993, username: 'pat@acme.example', password: 'abcd' }, {
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    dial: (endpoint, ms) => dialTls({ ...endpoint, host: '127.0.0.1', port }, ms),
  })
  const box = await session.examineInbox()
  await session.logout()
  result = { ok: true, box }
} catch (e) { result = { ok: false, failure: e instanceof ImapError ? e.failure : 'other' } }
console.log(JSON.stringify({ result, commands }))
process.exit(0)
