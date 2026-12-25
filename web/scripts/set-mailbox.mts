// Operator: connect one workspace's own mailbox with an app password, as Connect mailbox in Settings does, for a
// workspace whose owner cannot type the app password there (Refs #2122). Not reachable from the web app: it runs on the
// host with the release's env (DB_PATH or DATABASE_URL, and DAZL_MASTER_KEY), as the app user.
//
//   cd web && printf '%s' "$APP_PASSWORD" | node --experimental-strip-types scripts/set-mailbox.mts --workspace <workspace id> \
//     --operator "<your name>" --username <mailbox address> --host <outgoing server> [--port 587] [--imap-host <incoming server>]
//
// $APP_PASSWORD: set by whatever holds the secret (a secrets runner, or `read -rs APP_PASSWORD` and `unset` after). The
// app password is read from stdin only, never from an argument, so it stays out of the process list and shell
// history; it is never printed. lib/email/connect-mailbox.ts does the rest: the route's checks, a sign-in to the outgoing
// server and the incoming one before anything is saved, and a credential.saved audit event with op:<operator> as the
// actor. Prints the connected mailbox and exits 0, or prints the refusal and exits 1.
import { readSync } from 'node:fs'
import { isatty } from 'node:tty'
import { getDb } from '../lib/db/client.ts'
import { operatorConnectMailbox } from '../lib/email/connect-mailbox.ts'

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined }
const workspace = arg('workspace'), operator = arg('operator'), imapHost = arg('imap-host')
if (!workspace || !operator || !arg('username') || !arg('host')) {
  console.error('usage: printf %s "$APP_PASSWORD" | ... --workspace <id> --operator "<name>" --username <address> --host <outgoing server> [--port 587] [--imap-host <incoming server>]')
  process.exit(2)
}
if (isatty(0)) { console.error('pipe the app password on stdin: a typed one would show on the screen'); process.exit(2) }
// Reading stops a little past the longest password the route accepts (1,024 characters), which it then refuses, so a
// large stream piped by mistake is never held in memory on the host.
const read: Buffer[] = []
for (let size = 0; size <= 4096;) {
  const chunk = Buffer.alloc(4096), n = readSync(0, chunk)
  if (n === 0) break
  read.push(chunk.subarray(0, n)); size += n
}
const password = Buffer.concat(read).toString('utf8').replace(/\r?\n$/, '')
// The operator names the incoming server on purpose, which is what imapHostConfirmed tells the route.
const body = { host: arg('host'), port: Number(arg('port') ?? 587), username: arg('username'), password, ...(imapHost ? { imapHost, imapHostConfirmed: true } : {}) }
try {
  const r = await operatorConnectMailbox(await getDb(), { workspace, operator, body })
  if (r.ok) console.log(JSON.stringify({ workspace, ...r.body }))
  else console.error(JSON.stringify({ workspace, status: r.status, ...r.body }))
  process.exit(r.ok ? 0 : 1)
} catch (e) { console.error(e instanceof Error ? e.message : 'failed'); process.exit(1) }
