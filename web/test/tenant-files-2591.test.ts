// #2591 row 7, Files: "Customer uploads and downloads their own spreadsheets and documents, in their own isolated space",
// with "the agent has no shell and no access to the server's files" and "off by default until its check passes".
// The files are the ones in test/helpers/files-fixtures.ts: dazl's own Word and CSV brief, a domain workbook and a PDF.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { checkUpload, cleanFileName, migrateFiles, saveFile, FILE_KINDS, MAX_FILE_BYTES, MAX_FILES, MAX_NAME } from '../lib/files/store.ts'
import { briefSheet, briefWord, domainWorkbook, onePagePdf } from './helpers/files-fixtures.ts'

const kind = (name: string, bytes: Buffer) => { const r = checkUpload(name, bytes); return r.ok ? r.kind : `refused ${r.status}` }

test('#2591 files: a workbook, a Word document, a CSV, a PDF and plain text are kept as the type their name says', () => {
  assert.equal(kind('Q4 accounts.xlsx', domainWorkbook()), 'xlsx')
  assert.equal(kind('dazl-brief-fieldcrew.docx', briefWord()), 'docx')
  assert.equal(kind('dazl-brief-fieldcrew.csv', briefSheet()), 'csv')
  assert.equal(kind('Account plan.PDF', onePagePdf()), 'pdf')
  assert.equal(kind('domains.tsv', Buffer.from('Company domain\tNote\r\nfieldcrew.example\tSeries A\r\n')), 'tsv')
  assert.equal(kind('call notes.txt', Buffer.from('Fieldcrew: asked for pricing in January.\n')), 'txt')
  assert.equal(kind('pitch.md', Buffer.from('# Fieldcrew\n\n- Series A, March 2026\n')), 'md')
})

test('#2591 files: a file whose content is not what its name says is refused', () => {
  assert.equal(kind('accounts.xlsx', briefWord()), 'refused 415')
  assert.equal(kind('brief.docx', domainWorkbook()), 'refused 415')
  assert.equal(kind('plan.pdf', briefSheet()), 'refused 415')
  assert.equal(kind('domains.csv', domainWorkbook()), 'refused 415')
  assert.equal(kind('brief.docx', Buffer.from('PK\u0003\u0004 not really an archive')), 'refused 415')
})

test('#2591 files: types dazl does not keep are refused, old Office formats and macro workbooks included', () => {
  for (const name of ['setup.exe', 'page.html', 'logo.svg', 'accounts.xls', 'brief.doc', 'accounts.xlsm', 'accounts', 'archive.zip'])
    assert.equal(kind(name, domainWorkbook()), 'refused 415', name)
  const old = checkUpload('accounts.xls', domainWorkbook())
  assert.equal(old.ok, false)
  assert.match(!old.ok ? old.error : '', /\.xlsx/)
  // a macro-enabled workbook renamed .xlsx still carries its macro part, in any letter case (Office part names ignore case)
  for (const part of ['xl/vbaProject.bin', 'xl/VBAProject.bin'])
    assert.equal(kind('accounts.xlsx', domainWorkbook([[part, Buffer.from('Attribute VB_Name = "Module1"')]])), 'refused 415', part)
  const odd = checkUpload('accounts.constructor', domainWorkbook())
  assert.equal(odd.ok, false)
  assert.doesNotMatch(!odd.ok ? odd.error : '', /function/)
})

test('#2591 files: a sheet saved as UTF-16 "Unicode text" is refused with how to save it, and an empty file is refused', () => {
  const unicodeText = Buffer.from('\ufeffCompany domain\r\nfieldcrew.example\r\n', 'utf16le')
  const r = checkUpload('domains.csv', unicodeText)
  assert.equal(r.ok, false)
  assert.match(!r.ok ? r.error : '', /UTF-8/)
  assert.equal(kind('domains.csv', Buffer.alloc(0)), 'refused 400')
})

test('#2591 files: the table refuses what the upload check refuses, and a workspace keeps at most MAX_FILES files', async () => {
  const raw = new Database(':memory:'); migrateFiles(raw)
  let n = 0
  const put = (name: string, kind: string, size: number) => { n++; raw.prepare("INSERT INTO tenant_files (id, tenant_id, seq, name, kind, size, sha256, content, created_at) VALUES (?, 'A', ?, ?, ?, ?, ?, 'eA==', 1)").run(`f${n}`, n, name, kind, size, '0'.repeat(64)) }
  for (const k of FILE_KINDS) put(`x.${k}`, k, 1)
  put('n'.repeat(MAX_NAME), 'csv', MAX_FILE_BYTES)
  assert.throws(() => put('n'.repeat(MAX_NAME + 1), 'csv', 1), /CHECK constraint/)
  assert.throws(() => put('x.csv', 'csv', MAX_FILE_BYTES + 1), /CHECK constraint/)
  assert.throws(() => put('x.exe', 'exe', 1), /CHECK constraint/)

  const fresh = new Database(':memory:'); migrateFiles(fresh)
  const db = sqliteDb(fresh)
  const sheet = (i: number) => ({ name: `domains-${i}.csv`, kind: 'csv' as const, bytes: Buffer.from('Company domain\r\nfieldcrew.example\r\n') })
  for (let i = 0; i < MAX_FILES; i++) assert.equal((await saveFile(db, 'A', sheet(i))).ok, true, `file ${i + 1}`)
  const over = await saveFile(db, 'A', sheet(MAX_FILES))
  assert.equal(over.ok ? 'kept' : over.status, 413)
  assert.match(over.ok ? '' : over.error, new RegExp(`${MAX_FILES} files`))
  assert.equal(fresh.prepare("SELECT count(*) FROM tenant_files WHERE tenant_id = 'A'").pluck().get(), MAX_FILES)
  assert.equal((await saveFile(db, 'B', sheet(0))).ok, true, 'the count is per workspace')
})

test('#2591 files: a name keeps no folder path, control or direction characters, so it can never point at a server file', () => {
  assert.equal(cleanFileName('../../etc/passwd.csv'), 'passwd.csv')
  assert.equal(cleanFileName('C:\\Users\\sam\\Desktop\\Q4 accounts.xlsx'), 'Q4 accounts.xlsx')
  assert.equal(cleanFileName('  brief\u0000\u0007 notes .txt '), 'brief notes .txt')
  assert.equal(cleanFileName('...hidden.csv'), 'hidden.csv')
  assert.equal(cleanFileName('/'), null)
  assert.equal(cleanFileName(' \u0000 '), null)
  // a right-to-left override makes "invoice\u202Eslx.exe" look like "invoiceexe.xls": with it removed, the real type shows
  assert.equal(cleanFileName('invoice\u202Eslx.exe'), 'invoiceslx.exe')
  assert.equal(kind('invoice\u202Eslx.exe', domainWorkbook()), 'refused 415')
  const long = cleanFileName(`${'Fieldcrew account plan '.repeat(12)}.docx`)!
  assert.equal(long.length, 160)
  assert.ok(long.endsWith('.docx'))
})

test('#2591 files: the files routes, on a real store', () => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT; delete env.DAZL_FILES_ENABLED
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts', '--loader', './test/helpers/tenant-route-loader.mjs', '--test', '--test-reporter=tap', './test/helpers/tenant-files-route-runtime.mts'],
    { cwd: fileURLToPath(new URL('../', import.meta.url)), env, encoding: 'utf8', timeout: 90000 })
  assert.equal(result.error, undefined); assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /# pass 6\b/)
})
