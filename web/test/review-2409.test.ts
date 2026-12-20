// Review of the launch train #2409 (xhawk, 2026-12-20): each case here was reproduced on the train's head 0444f9eb before its fix.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { CLAUDE_MODEL, parseClaudeTurn } from '../scripts/claude-local.mts'
import { nameBound, tiedToName } from '../lib/outreach/generic-inbox.ts'
import { namesOtherMonth } from '../lib/discover/reason-dates.ts'
import { mimeTree } from '../lib/email/mime-tree.ts'

type Event = Record<string, unknown>
const lines = (events: Event[]) => events.map(e => JSON.stringify(e)).join('\n') + '\n'
function searchTurn(resultText: string, urls: string[]) {
  return lines([
    { type: 'system', subtype: 'init', model: CLAUDE_MODEL, tools: ['StructuredOutput', 'WebSearch'], mcp_servers: [], apiKeySource: 'none' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w1', name: 'WebSearch', input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w1', content: resultText }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 's1', name: 'StructuredOutput', input: {} }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'x', total_cost_usd: 0, modelUsage: { [CLAUDE_MODEL]: {} }, structured_output: { groups: [urls.map(url => ({ url }))] } },
  ])
}

test('#2249 only a url field of the search result is a returned link; a url in a title or in the result prose is not', () => {
  const real = 'https://real.example/opening', title = 'https://title.example/x', prose = 'https://prose.example/y'
  const text = `Web search results for query: "clinic opening"\n\nLinks: [{"title":"${title}","url":"${real}"},{"title":"Second \\"quoted\\" [one]","url":"https://real.example/two"}]\n\nThe article also cites "${prose}" and ${title}.`
  const kept = JSON.parse(parseClaudeTurn(searchTurn(text, [real, title, prose, 'https://real.example/two']), true).answer)
  assert.deepEqual(kept, [[{ url: real }, { url: 'https://real.example/two' }]])
  // links that appear only in prose, never in a url field, are a failed turn, not a result
  assert.throws(() => parseClaudeTurn(searchTurn(`Links: []\n\nSee "${prose}".`, [prose]), true), /codex_turn_failed/)
  // two searches in one result: both link lists count
  assert.equal(JSON.parse(parseClaudeTurn(searchTurn(`Links: [{"title":"a","url":"${real}"}]\nLinks: [{"title":"b","url":"${prose}"}]`, [real, prose]), true).answer)[0].length, 2)
})

test('#2251 a short address spells a name with ł, ø or ß in its plain letters (pawel@ for Paweł Małecki)', () => {
  for (const [local, name] of [['pawel', 'Paweł Małecki'], ['malecki', 'Paweł Małecki'], ['pmalecki', 'Paweł Małecki'], ['soren', 'Søren Møller'], ['smoller', 'Søren Møller'], ['strauss', 'Nina Strauß'], ['nstrauss', 'Nina Strauß']])
    assert.ok(nameBound(local, name) && tiedToName(local, name), `${local}@ is ${name}'s`)
  // a written-out spelling still needs both full names, and a colleague's address still fits no one else
  assert.equal(nameBound('mueller', 'Jörg Müller'), false)
  assert.equal(nameBound('s', 'Søren Møller'), false)
  assert.equal(nameBound('eva.klein', 'Paweł Małecki'), false)
})

test('#2250 a month the company history names is not the event month', () => {
  assert.equal(namesOtherMonth('Founded in March 2020, Aurora Clinic opened its second office', '2026-12-15'), false)
  assert.equal(namesOtherMonth('Aurora Clinic, in business since May 2019, opened its second office.', '2026-12-15'), false)
  // the event's own month still conflicts
  assert.equal(namesOtherMonth('Aurora Clinic opened its second office in March 2026', '2026-12-15'), true)
  assert.equal(namesOtherMonth('Founded in March 2020, Aurora Clinic opened its second office in March 2026', '2026-12-15'), true)
})

test('reply reading: a line that only starts with the boundary is text, not a new part', () => {
  const raw = Buffer.from('Content-Type: multipart/mixed; boundary="abc"\r\n\r\n--abc\r\nContent-Type: text/plain\r\n\r\nhello\r\n--abcXYZ please unsubscribe me\r\nmore\r\n--abc \r\nContent-Type: text/plain\r\n\r\nsecond\r\n--abc--\r\n')
  const parts = (mimeTree(raw) as unknown as { parts: { body: { data: string } }[] }).parts
  const text = parts.map(p => Buffer.from(p.body.data, 'base64url').toString())
  assert.deepEqual(text, ['hello\r\n--abcXYZ please unsubscribe me\r\nmore', 'second'])
})

test('#2122 an older IMAP read finishing late never overwrites a newer one', async () => {
  const { recordImapRead } = await import('../lib/outreach/mailbox.ts')
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE mail_read_consent (tenant_id TEXT PRIMARY KEY, version TEXT, accepted_at INTEGER);
    CREATE TABLE mailbox_connections (id TEXT PRIMARY KEY, tenant_id TEXT, provider TEXT, imap_uidvalidity INTEGER, imap_last_uid INTEGER, imap_state TEXT, imap_state_at INTEGER, imap_read_at INTEGER, imap_host TEXT, imap_password_encrypted TEXT);
    INSERT INTO mailbox_connections (id, tenant_id, provider) VALUES ('c1', 't', 'smtp')`)
  const row = () => db.prepare('SELECT imap_state AS state, imap_state_at AS at, imap_read_at AS readAt FROM mailbox_connections').get()
  assert.equal(recordImapRead(db as never, 't', 'c1', { state: 'ok', now: 200, complete: true }), true)        // the newer read, started at 200
  assert.equal(recordImapRead(db as never, 't', 'c1', { state: 'timeout', now: 100 }), false)                   // the older one, started at 100
  assert.deepEqual(row(), { state: 'ok', at: 200, readAt: 200 })
  assert.equal(recordImapRead(db as never, 't', 'c1', { state: 'sign_in', now: 300 }), true)                  // a later failure still shows
  assert.deepEqual(row(), { state: 'sign_in', at: 300, readAt: 200 })
})

test('#2122 two IMAP reads started in the same second: the one started last decides the state, whichever finishes first', async () => {
  const { beginImapRead, recordImapRead } = await import('../lib/outreach/mailbox.ts')
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE mail_read_consent (tenant_id TEXT PRIMARY KEY, version TEXT, accepted_at INTEGER);
    CREATE TABLE mailbox_connections (id TEXT PRIMARY KEY, tenant_id TEXT, provider TEXT, imap_uidvalidity INTEGER, imap_last_uid INTEGER, imap_state TEXT, imap_state_at INTEGER, imap_read_at INTEGER, imap_attempt INTEGER, imap_host TEXT, imap_password_encrypted TEXT);
    INSERT INTO mailbox_connections (id, tenant_id, provider) VALUES ('c1', 't', 'smtp'), ('c2', 'u', 'smtp')`)
  const row = () => db.prepare("SELECT imap_state AS state, imap_state_at AS at, imap_read_at AS readAt FROM mailbox_connections WHERE id = 'c1'").get()
  const older = beginImapRead(db as never, 't', 'c1'), newer = beginImapRead(db as never, 't', 'c1')
  assert.ok(older !== null && newer !== null && newer > older)
  assert.equal(recordImapRead(db as never, 't', 'c1', { state: 'ok', now: 100, complete: true, attempt: newer! }), true)
  assert.equal(recordImapRead(db as never, 't', 'c1', { state: 'timeout', now: 100, attempt: older! }), false)
  assert.deepEqual(row(), { state: 'ok', at: 100, readAt: 100 })
  // the other order: the older one finishes first and is then replaced by the newer one's failure
  const a = beginImapRead(db as never, 't', 'c1')!, b = beginImapRead(db as never, 't', 'c1')!
  assert.equal(recordImapRead(db as never, 't', 'c1', { state: 'ok', now: 101, complete: true, attempt: a }), false)
  assert.equal(recordImapRead(db as never, 't', 'c1', { state: 'sign_in', now: 101, attempt: b }), true)
  assert.deepEqual(row(), { state: 'sign_in', at: 101, readAt: 100 })
  // another workspace's connection id starts nothing here
  assert.equal(beginImapRead(db as never, 'u', 'c1'), null)
})

test('#2122 an older IMAP read that saw the mailbox before it was renumbered never puts back the old position', async () => {
  const { beginImapRead, recordImapRead, saveImapPosition } = await import('../lib/outreach/mailbox.ts')
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE mail_read_consent (tenant_id TEXT PRIMARY KEY, version TEXT, accepted_at INTEGER);
    CREATE TABLE mailbox_connections (id TEXT PRIMARY KEY, tenant_id TEXT, provider TEXT, imap_uidvalidity INTEGER, imap_last_uid INTEGER, imap_state TEXT, imap_state_at INTEGER, imap_read_at INTEGER, imap_attempt INTEGER, imap_host TEXT, imap_password_encrypted TEXT);
    INSERT INTO mailbox_connections (id, tenant_id, provider, imap_uidvalidity, imap_last_uid) VALUES ('c1', 't', 'smtp', 1, 400)`)
  const at = () => db.prepare('SELECT imap_uidvalidity AS v, imap_last_uid AS u FROM mailbox_connections').get()
  const older = beginImapRead(db as never, 't', 'c1'), newer = beginImapRead(db as never, 't', 'c1')
  saveImapPosition(db as never, 't', 'c1', { uidValidity: 2, lastUid: 10 }, newer)
  recordImapRead(db as never, 't', 'c1', { state: 'ok', now: 100, cursor: { uidValidity: 2, lastUid: 10 }, complete: true, attempt: newer })
  saveImapPosition(db as never, 't', 'c1', { uidValidity: 1, lastUid: 500 }, older)
  recordImapRead(db as never, 't', 'c1', { state: 'timeout', now: 100, cursor: { uidValidity: 1, lastUid: 501 }, attempt: older })
  assert.deepEqual(at(), { v: 2, u: 10 })
  // the newest read still moves forward, and never back inside one numbering
  saveImapPosition(db as never, 't', 'c1', { uidValidity: 2, lastUid: 12 }, newer)
  saveImapPosition(db as never, 't', 'c1', { uidValidity: 2, lastUid: 11 }, newer)
  assert.deepEqual(at(), { v: 2, u: 12 })
})

test('#2122 IMAP position on SQLite: the other finish order, and stores or callers with no attempt number', async () => {
  const { beginImapRead, recordImapRead, saveImapPosition } = await import('../lib/outreach/mailbox.ts')
  const table = (attempt: boolean) => `CREATE TABLE mail_read_consent (tenant_id TEXT PRIMARY KEY, version TEXT, accepted_at INTEGER);
    CREATE TABLE mailbox_connections (id TEXT PRIMARY KEY, tenant_id TEXT, provider TEXT, imap_uidvalidity INTEGER, imap_last_uid INTEGER, imap_state TEXT, imap_state_at INTEGER, imap_read_at INTEGER,${attempt ? ' imap_attempt INTEGER,' : ''} imap_host TEXT, imap_password_encrypted TEXT);
    INSERT INTO mailbox_connections (id, tenant_id, provider, imap_uidvalidity, imap_last_uid) VALUES ('c1', 't', 'smtp', 1, 400)`
  const fresh = (attempt = true) => { const db = new Database(':memory:'); db.exec(table(attempt)); return db }
  const at = (db: Database.Database) => db.prepare('SELECT imap_uidvalidity AS v, imap_last_uid AS u, imap_state AS s FROM mailbox_connections').get()

  // the older read (UIDVALIDITY 2) finishes first, the newer one (UIDVALIDITY 3, after a renumbering) last: the newer one stands
  const a = fresh(), older = beginImapRead(a as never, 't', 'c1'), newer = beginImapRead(a as never, 't', 'c1')
  saveImapPosition(a as never, 't', 'c1', { uidValidity: 2, lastUid: 20 }, older)
  recordImapRead(a as never, 't', 'c1', { state: 'ok', now: 100, cursor: { uidValidity: 2, lastUid: 20 }, complete: true, attempt: older })
  assert.deepEqual(at(a), { v: 1, u: 400, s: null }, 'the older read writes nothing once a newer one has started')
  saveImapPosition(a as never, 't', 'c1', { uidValidity: 3, lastUid: 5 }, newer)
  recordImapRead(a as never, 't', 'c1', { state: 'sign_in', now: 100, cursor: { uidValidity: 3, lastUid: 5 }, attempt: newer })
  assert.deepEqual(at(a), { v: 3, u: 5, s: 'sign_in' })

  // a row from before the column existed: the first read numbers itself 1
  const b = fresh()
  assert.equal(beginImapRead(b as never, 't', 'c1'), 1)
  assert.equal(beginImapRead(b as never, 'other', 'c1'), null, 'another workspace starts nothing')

  // a store without the column (not yet migrated): no number, and the old rules apply as before
  const c = fresh(false)
  assert.equal(beginImapRead(c as never, 't', 'c1'), null)
  saveImapPosition(c as never, 't', 'c1', { uidValidity: 2, lastUid: 10 }, null)
  saveImapPosition(c as never, 't', 'c1', { uidValidity: 1, lastUid: 500 }, null)
  assert.deepEqual(at(c), { v: 1, u: 500, s: null }, 'legacy: without numbers a different UIDVALIDITY still replaces the position')
  assert.equal(recordImapRead(c as never, 't', 'c1', { state: 'ok', now: 200, attempt: null }), true)
  assert.equal(recordImapRead(c as never, 't', 'c1', { state: 'timeout', now: 100, attempt: null }), false, 'legacy: a later start still wins the state')

  // a number against a row that has none (column added, no read begun on it): nothing is written
  const d = fresh()
  saveImapPosition(d as never, 't', 'c1', { uidValidity: 9, lastUid: 1 }, 1)
  assert.equal(recordImapRead(d as never, 't', 'c1', { state: 'ok', now: 1, attempt: 1 }), false)
  assert.deepEqual(at(d), { v: 1, u: 400, s: null })
})
