// Operator: connect one workspace's own mailbox with an app password, as Connect mailbox in Settings does, for a
// workspace whose owner cannot type the app password there (Refs #2122). Not reachable from the web app: it runs on the
// host with the release's env (DB_PATH or DATABASE_URL, and DAZL_MASTER_KEY), as the app user.
//
//   cd web && <app password> | node --experimental-strip-types scripts/set-mailbox.mts --workspace <workspace id> \
//     --operator "<your name>" --username <mailbox address> --host <outgoing server> [--port 587] [--imap-host <incoming server>]
//
// The app password is read from stdin only, never from an argument, so it stays out of the process list and shell
// history; it is never printed. lib/email/connect-mailbox.ts does the rest: the route's checks, a sign-in to the outgoing
// server and the incoming one before anything is saved, and a credential.saved audit event with op:<operator> as the
// actor. Prints the connected mailbox and exits 0, or prints the refusal and exits 1.
import { readFileSync } from 'node:fs'
import { getDb } from '../lib/db/client.ts'
import { operatorConnectMailbox } from '../lib/email/connect-mailbox.ts'

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : undefined }
const workspace = arg('workspace'), operator = arg('operator'), imapHost = arg('imap-host')
if (!workspace || !operator || !arg('username') || !arg('host')) {
  console.error('usage: <app password> | ... --workspace <id> --operator "<name>" --username <address> --host <outgoing server> [--port 587] [--imap-host <incoming server>]')
  process.exit(2)
}
if (process.stdin.isTTY) { console.error('pipe the app password on stdin: a typed one would show on the screen'); process.exit(2) }
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
// The operator names the incoming server on purpose, which is what imapHostConfirmed tells the route.
const body = { host: arg('host'), port: Number(arg('port') ?? 587), username: arg('username'), password, ...(imapHost ? { imapHost, imapHostConfirmed: true } : {}) }
try {
  const r = await operatorConnectMailbox(await getDb(), { workspace, operator, body })
  if (r.ok) console.log(JSON.stringify({ workspace, ...r.body }))
  else console.error(JSON.stringify({ workspace, status: r.status, ...r.body }))
  process.exit(r.ok ? 0 : 1)
} catch (e) { console.error(e instanceof Error ? e.message : 'failed'); process.exit(1) }
