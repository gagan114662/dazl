// #2122: the operator command that connects a workspace's own mailbox on the host (scripts/set-mailbox.mts), for an
// owner who cannot type the app password into Settings. It must connect exactly as Connect mailbox does and never show
// the password. The mail servers are fakes handed to the shared connect function; the command itself runs as a
// separate process on a throwaway store, where it is refused before any connection.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { operatorConnectMailbox, type ConnectDeps } from '../lib/email/connect-mailbox.ts'
import { imapMailboxStatus, loadSmtpMailbox } from '../lib/email/smtp-store.ts'

const MASTER = Buffer.alloc(32, 7)
const SHOWN = 'abcd efgh ijkl mnop' // an app password as Google shows it
const CLEAN = 'abcdefghijklmnop'
const BODY = { host: 'smtp.gmail.com', port: 587, username: 'owner@seller.example', password: SHOWN, imapHost: 'imap.gmail.com', imapHostConfirmed: true }

function store(file = ':memory:') {
  const raw = new Database(file); migrateAllSqlite(raw)
  raw.prepare("INSERT INTO users (id, email, password_hash, salt, created_at) VALUES ('A', 'owner@seller.example', 'x', 'y', 1000), ('B', 'other@seller.example', 'x', 'y', 1000)").run()
  raw.prepare("INSERT INTO organizations (id, name, kind, created_by, created_at) VALUES ('A', 'b', 'personal', 'A', 1000)").run()
  return raw
}
const lookup = async () => [{ address: '8.8.8.8', family: 4 as const }]
// What each fake server was asked to sign in with; refuse: answer that sign-in with a refusal.
function servers(o: { refuseSmtp?: boolean; refuseImap?: boolean } = {}) {
  const smtp: unknown[] = [], imap: string[] = []
  const deps: ConnectDeps = {
    smtp: {
      lookup,
      connect: options => {
        smtp.push(options.auth)
        return { verify: async () => { if (o.refuseSmtp) throw Object.assign(new Error('535 refused'), { code: 'EAUTH' }); return true }, close: () => {} }
      },
    },
    imap: {
      lookup,
      dial: async () => {
        let deliver: (chunk: Buffer) => void = () => {}
        return {
          write: (line: string) => {
            const tag = line.split(' ')[0]
            if (line.includes(' LOGIN ')) imap.push(line)
            const reply = line.includes(' LOGIN ') && o.refuseImap ? `${tag} NO refused\r\n`
              : line.includes(' EXAMINE ') ? `* OK [UIDVALIDITY 7] ok\r\n* OK [UIDNEXT 4] ok\r\n${tag} OK done\r\n` : `${tag} OK done\r\n`
            setImmediate(() => deliver(Buffer.from(reply)))
          },
          onData: (cb: (chunk: Buffer) => void) => { deliver = cb; setImmediate(() => cb(Buffer.from('* OK ready\r\n'))) },
          onEnd: () => {}, close: () => {},
        }
      },
    },
  }
  return { deps, smtp, imap }
}
const saved = (raw: Database.Database) => raw.prepare("SELECT count(*) AS n FROM mailbox_connections WHERE tenant_id = 'A'").get() as { n: number }
const events = (raw: Database.Database) => raw.prepare("SELECT tenant_id, actor_id, actor_kind, action, resource_type, resource_id FROM audit_events WHERE action LIKE 'credential.%'").all()

test('#2122 the operator command connects a mailbox as Settings does: cleaned app password, both servers, the operator in the audit trail', async () => {
  process.env.DAZL_MASTER_KEY = MASTER.toString('base64')
  const raw = store(), db = sqliteDb(raw), s = servers()
  const r = await operatorConnectMailbox(db, { workspace: 'A', operator: 'Pat Operator', body: { ...BODY } }, s.deps)
  assert.ok(r.ok)
  assert.deepEqual(r.body, {
    mailbox: { id: r.id, host: 'smtp.gmail.com', port: 587, username: 'owner@seller.example' },
    imap: { host: 'imap.gmail.com', port: 993, state: null, state_at: null, read_at: null },
  })
  // Google's four groups are joined before either server sees the password, as the route does for a pasted one
  assert.deepEqual(s.smtp, [{ user: 'owner@seller.example', pass: CLEAN }])
  assert.equal(s.imap.length, 1)
  assert.match(s.imap[0], new RegExp(`LOGIN "owner@seller\\.example" "${CLEAN}"`))
  assert.equal((await loadSmtpMailbox(db, 'A', r.id, MASTER))?.password, CLEAN)
  assert.deepEqual(await imapMailboxStatus(db, 'A'), { host: 'imap.gmail.com', port: 993, state: null, state_at: null, read_at: null })
  assert.deepEqual(events(raw), [{ tenant_id: 'A', actor_id: 'op:Pat Operator', actor_kind: 'support', action: 'credential.saved', resource_type: 'smtp', resource_id: r.id }])
  for (const secret of [SHOWN, CLEAN]) assert.ok(!JSON.stringify(r).includes(secret), 'the answer never carries the password')
})

test('#2122 the operator command saves nothing and records nothing when a check or a sign-in fails', async () => {
  process.env.DAZL_MASTER_KEY = MASTER.toString('base64')
  const raw = store(), db = sqliteDb(raw)
  const run = async (o: { workspace?: string; body?: Record<string, unknown>; refuseSmtp?: boolean; refuseImap?: boolean }) => {
    const s = servers(o)
    const r = await operatorConnectMailbox(db, { workspace: o.workspace ?? 'A', operator: 'Pat Operator', body: o.body ?? { ...BODY } }, s.deps)
    return { r: r.ok ? { ok: true } : { status: r.status, body: r.body }, signIns: s.smtp.length + s.imap.length }
  }
  assert.deepEqual(await run({ workspace: 'Z' }), { r: { status: 404, body: { error: 'No such workspace' } }, signIns: 0 })
  // an account is not a workspace unless a workspace row names it
  assert.deepEqual(await run({ workspace: 'B' }), { r: { status: 404, body: { error: 'No such workspace' } }, signIns: 0 })
  assert.deepEqual(await run({ body: { ...BODY, port: 25 } }), { r: { status: 400, body: { error: 'Invalid SMTP settings' } }, signIns: 0 })
  assert.deepEqual(await run({ body: { ...BODY, username: 'owner' } }), { r: { status: 400, body: { error: 'Invalid SMTP settings' } }, signIns: 0 })
  assert.deepEqual(await run({ refuseSmtp: true }), { r: { status: 422, body: { error: 'Could not verify the SMTP mailbox' } }, signIns: 1 })
  assert.deepEqual(await run({ refuseImap: true }), { r: { status: 422, body: { error: 'Could not verify the incoming mail server', part: 'incoming' } }, signIns: 2 })
  assert.equal(saved(raw).n, 0)
  assert.deepEqual(events(raw), [])
  // control: the same store and servers connect once nothing refuses
  assert.deepEqual(await run({}), { r: { ok: true }, signIns: 2 })
  assert.equal(saved(raw).n, 1)
})

// The bug this guards: the save commits before the audit write, so a refused audit write read as a failed connect
// while the mailbox was in fact connected.
test('#2122 an audit write refused after the save tells the operator which mailbox stays connected', async () => {
  process.env.DAZL_MASTER_KEY = MASTER.toString('base64')
  const raw = store(), db = sqliteDb(raw), s = servers()
  raw.exec("CREATE TRIGGER refuse_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit write refused'); END")
  const error = await operatorConnectMailbox(db, { workspace: 'A', operator: 'Pat Operator', body: { ...BODY } }, s.deps).then(() => null, (e: unknown) => e)
  assert.ok(error instanceof Error)
  const row = raw.prepare("SELECT id FROM mailbox_connections WHERE tenant_id = 'A'").get() as { id: string }
  assert.equal(error.message, `mailbox ${row.id} is connected, but its credential.saved audit event was not recorded: audit write refused`)
  assert.equal((await loadSmtpMailbox(db, 'A', row.id, MASTER))?.password, CLEAN)
  assert.deepEqual(events(raw), [])
  for (const secret of [SHOWN, CLEAN]) assert.ok(!error.message.includes(secret))
})

test('#2122 the command reads the app password from stdin and prints it nowhere, refused or not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'set-mailbox-2122-'))
  try {
    const file = join(dir, 'app.db')
    store(file).close()
    const env: NodeJS.ProcessEnv = { ...process.env, DB_PATH: file }
    delete env.NODE_TEST_CONTEXT
    // 192.0.2.10: an address, not a server name, so the outgoing sign-in is refused before any connection is opened
    const flags = ['--workspace', 'A', '--operator', 'Pat Operator', '--username', 'owner@seller.example', '--host', '192.0.2.10', '--imap-host', 'imap.seller.example']
    const command = ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', 'scripts/set-mailbox.mts', ...flags]
    const cwd = fileURLToPath(new URL('../', import.meta.url))
    const run = (input: string, args = flags) => spawnSync(process.execPath, [...command.slice(0, -flags.length), ...args], { cwd, env, input, encoding: 'utf8', timeout: 60_000 })
    const typed = run(`${SHOWN}\n`)
    assert.equal(typed.status, 1, typed.stderr)
    assert.deepEqual(JSON.parse(typed.stderr.trim().split('\n').at(-1)!), { workspace: 'A', status: 422, error: 'Could not verify the SMTP mailbox' })
    // control: with nothing on stdin there is no password, and the route's own check refuses it before any sign-in
    const empty = run('')
    assert.equal(empty.status, 1, empty.stderr)
    assert.deepEqual(JSON.parse(empty.stderr.trim().split('\n').at(-1)!), { workspace: 'A', status: 400, error: 'Invalid SMTP settings' })
    // a stream piped by mistake that never ends: the command stops reading past the longest password the route takes,
    // and the route refuses it, instead of reading until the host runs out of memory (it would never exit)
    const flood = spawn(process.execPath, command, { cwd, env })
    let floodErr = '', exited = false
    flood.stderr.on('data', d => { floodErr += d })
    flood.stdin.on('error', () => {}) // EPIPE once the command has stopped reading
    const block = Buffer.alloc(64 * 1024, 'x')
    const feed = () => { if (!exited) flood.stdin.write(block, e => { if (!e) feed() }) }
    feed()
    const killer = setTimeout(() => flood.kill(), 30_000)
    const floodCode = await new Promise(resolve => flood.on('exit', code => { exited = true; clearTimeout(killer); resolve(code) }))
    assert.equal(floodCode, 1, floodErr)
    assert.deepEqual(JSON.parse(floodErr.trim().split('\n').at(-1)!), { workspace: 'A', status: 400, error: 'Invalid SMTP settings' })
    assert.ok(floodErr.length < 2000, 'the input is not echoed')
    const unnamed = run(`${SHOWN}\n`, flags.filter((_, i) => i !== 2 && i !== 3))
    assert.equal(unnamed.status, 2)
    assert.match(unnamed.stderr, /usage: .*--operator/)
    for (const out of [typed, empty, unnamed]) for (const secret of [SHOWN, CLEAN]) assert.ok(!(out.stdout + out.stderr).includes(secret))
    const raw = new Database(file)
    assert.equal(saved(raw).n, 0)
    raw.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
