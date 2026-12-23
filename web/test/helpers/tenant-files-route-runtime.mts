// The REAL files routes (#2591 row 7) on an in-memory store with every migration. Two workspaces, A and B, each keep their
// own files; neither can see, fetch or remove the other's. Any network call fails the run, so nothing is ever sent.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { MAX_FILE_BYTES, MAX_WORKSPACE_BYTES } from '../../lib/files/store.ts'
import { briefSheet, briefWord, domainWorkbook, onePagePdf } from './files-fixtures.ts'
import * as files from '../../app/api/files/route.ts'
import * as file from '../../app/api/files/[id]/route.ts'

const fetchCalls: string[] = []
globalThis.fetch = (async (u: unknown) => { fetchCalls.push(String(u)); throw new Error('Unexpected network call') }) as typeof fetch
const A = { id: 'A', business_name: 'Fieldcrew' }, B = { id: 'B', business_name: 'Harbor Ledger' }
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

let db: Database.Database
beforeEach(() => {
  db = new Database(':memory:'); migrateAllSqlite(db); setScanDb(db); setUser(A)
  process.env.DAZL_FILES_ENABLED = '1'
})

const same = { host: 'localhost', origin: 'http://localhost' }
const upload = (name: string, bytes: Buffer, headers: Record<string, string> = same) => files.POST(new NextRequest('http://localhost/api/files', {
  method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name), ...headers }, body: new Uint8Array(bytes) }))
const list = async () => { const r = await files.GET(); return { status: r.status, body: await r.json() as { files: { id: string; name: string; kind: string; size: number }[]; used_bytes: number } } }
const download = (id: string) => file.GET(new NextRequest(`http://localhost/api/files/${id}`), { params: Promise.resolve({ id }) })
const remove = (id: string) => file.DELETE(new NextRequest(`http://localhost/api/files/${id}`, { method: 'DELETE', headers: { 'content-type': 'application/json', ...same } }), { params: Promise.resolve({ id }) })
const uploaded = async (name: string, bytes: Buffer) => { const r = await upload(name, bytes); assert.equal(r.status, 201, await r.clone().text()); return (await r.json() as { file: { id: string } }).file.id }
const stored = () => db.prepare('SELECT tenant_id, name, kind, size, sha256, content FROM tenant_files ORDER BY rowid').all()

test('with the flag off, every files route answers not found and nothing is stored', async () => {
  delete process.env.DAZL_FILES_ENABLED
  const id = 'a'.repeat(24)
  const answers = [await upload('accounts.xlsx', domainWorkbook()), await files.GET(), await download(id), await remove(id)]
  assert.deepEqual(answers.map(r => r.status), [404, 404, 404, 404])
  assert.deepEqual(stored(), [])
})

test('a workspace uploads its spreadsheets and documents, sees them listed, and downloads each byte for byte', async () => {
  const kept: [string, Buffer, string][] = [
    ['Q4 accounts.xlsx', domainWorkbook(), XLSX], ['dazl-brief-fieldcrew.docx', briefWord(), DOCX],
    ['dazl-brief-fieldcrew.csv', briefSheet(), 'text/csv; charset=utf-8'], ['Account plan.pdf', onePagePdf(), 'application/pdf'],
  ]
  const ids: string[] = []
  for (const [name, bytes] of kept) ids.push(await uploaded(name, bytes))
  const shown = await list()
  assert.equal(shown.status, 200)
  assert.deepEqual(shown.body.files.map(f => [f.id, f.name, f.kind, f.size]),
    kept.map(([name, bytes], i) => [ids[i], name, name.split('.').pop(), bytes.length]).reverse())
  assert.equal(shown.body.used_bytes, kept.reduce((n, [, bytes]) => n + bytes.length, 0))
  for (const f of shown.body.files) assert.deepEqual(Object.keys(f).sort(), ['created_at', 'id', 'kind', 'name', 'size'], 'the list carries no file content')
  for (const [i, [name, bytes, type]] of kept.entries()) {
    const res = await download(ids[i])
    assert.equal(res.status, 200)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), bytes, name)
    assert.equal(res.headers.get('content-type'), type)
    assert.equal(res.headers.get('content-disposition'), `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`)
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(res.headers.get('content-security-policy'), "sandbox; default-src 'none'")
    assert.equal(res.headers.get('cache-control'), 'private, no-store')
  }
  // stored bytes that no longer match their checksum are never served
  db.prepare('UPDATE tenant_files SET content = ? WHERE id = ?').run(Buffer.from('Company domain\r\nother.example\r\n').toString('base64'), ids[2])
  await assert.rejects(download(ids[2]), /do not match their checksum/)
  assert.deepEqual(fetchCalls, [])
})

test("another workspace cannot list, download or delete a workspace's files, and its own upload stays its own", async () => {
  const mine = await uploaded('Q4 accounts.xlsx', domainWorkbook())
  const before = JSON.stringify(stored())
  setUser(B)
  // 'GET /api/files' as B: none of A's files
  assert.deepEqual((await list()).body.files, [])
  // 'GET /api/files/[id]' and 'DELETE /api/files/[id]' as B with A's id: not found, the same as an id that never existed
  for (const res of [await download(mine), await remove(mine)]) {
    assert.equal(res.status, 404)
    assert.equal((await res.text()).includes('fieldcrew.example'), false)
  }
  assert.equal(JSON.stringify(stored()), before)
  const theirs = await uploaded('pipeline.csv', Buffer.from('Company domain\r\nharborledger.example\r\n'))
  assert.deepEqual((await list()).body.files.map(f => f.id), [theirs])
  setUser(A)
  assert.deepEqual((await list()).body.files.map(f => f.id), [mine])
  assert.equal((await download(theirs)).status, 404)
})

test('an upload from another site, of a type dazl does not keep, or over the size limits is refused and stores nothing', async () => {
  const workbook = domainWorkbook()
  assert.equal((await upload('accounts.xlsx', workbook, { host: 'localhost', origin: 'https://elsewhere.example' })).status, 400)
  assert.equal((await upload('accounts.xlsx', workbook, { host: 'localhost' })).status, 400)
  assert.equal((await upload('setup.exe', workbook)).status, 415)
  assert.equal((await upload('accounts.xlsx', briefWord())).status, 415)
  const big = (bytes: number) => Buffer.from('fieldcrew.example\r\n'.repeat(Math.ceil(bytes / 19)).slice(0, bytes))
  const tooBig = await upload('domains.csv', big(MAX_FILE_BYTES + 1))
  assert.equal(tooBig.status, 413)
  assert.match((await tooBig.json() as { error: string }).error, /5 MB/)
  assert.deepEqual(stored(), [])
  // a workspace that holds its whole allowance takes nothing more until it deletes something
  const full = MAX_WORKSPACE_BYTES / MAX_FILE_BYTES
  for (let i = 0; i < full; i++) await uploaded(`domains-${i}.csv`, big(MAX_FILE_BYTES))
  const over = await upload('one more.txt', Buffer.from('Fieldcrew\n'))
  assert.equal(over.status, 413)
  assert.match((await over.json() as { error: string }).error, /25 MB/)
  assert.equal(stored().length, full)
})

test('a deleted file is gone from the list and can no longer be downloaded', async () => {
  const sheet = await uploaded('Q4 accounts.xlsx', domainWorkbook())
  const doc = await uploaded('dazl-brief-fieldcrew.docx', briefWord())
  const res = await remove(sheet)
  assert.equal(res.status, 200)
  assert.deepEqual((await list()).body.files.map(f => f.id), [doc])
  assert.equal((await download(sheet)).status, 404)
  assert.equal((await remove(sheet)).status, 404)
})

test('a name with a folder path is kept and downloaded without it; a non-ASCII name keeps its letters', async () => {
  const id = await uploaded('../../etc/passwd.csv', briefSheet())
  assert.deepEqual((await list()).body.files.map(f => f.name), ['passwd.csv'])
  assert.equal((await download(id)).headers.get('content-disposition'), `attachment; filename="passwd.csv"; filename*=UTF-8''passwd.csv`)
  const accented = await uploaded("Résumé d'équipe \"Q1\".docx", briefWord())
  assert.equal((await download(accented)).headers.get('content-disposition'),
    `attachment; filename="R_sum_ d'_quipe _Q1_.docx"; filename*=UTF-8''R%C3%A9sum%C3%A9%20d%27%C3%A9quipe%20%22Q1%22.docx`)
})
