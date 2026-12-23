// A workspace's own files (#2591 row 7): spreadsheets and documents a member uploads, lists, downloads and deletes, in a
// space no other workspace can reach. Off unless DAZL_FILES_ENABLED=1.
//
// The bytes live in the database, base64 in a TEXT column, never as a file of their own: no name or id a caller sends
// ever becomes a path, so nothing here can read or write a server file. Base64 TEXT keeps both engines on the column
// types the Postgres translator accepts (scripts/pg-migrate/translate-schema.ts) and on the Db layer's string
// parameters.
// tenant_id is the row's tenant column (lib/tenant/scope.ts), so the workspace's data export carries its files and the
// workspace's deletion erases them (lib/tenant/lifecycle.ts). Postgres: lib/db/migrations/pg/0104_tenant_files.sql.
//
// The type is the name's extension, and the content must be that type: a workbook or Word file is a zip archive holding
// the part its software opens first, a PDF starts with its header, a text file is UTF-8 without NUL bytes. Old binary
// Office formats and macro workbooks are refused. Downloads carry the type dazl chose, never one the uploader sent.
import { createHash, randomBytes } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Db } from '../db/client.ts'

export const filesEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.DAZL_FILES_ENABLED === '1'

export const MAX_FILE_BYTES = 5 * 1024 * 1024
export const MAX_WORKSPACE_BYTES = 25 * 1024 * 1024
export const MAX_FILES = 50
export const MAX_NAME = 160
export const FILE_TOO_BIG = `A file can be at most ${MAX_FILE_BYTES / 1024 / 1024} MB.`

// The zip part each Office type's software opens first.
const KINDS = {
  csv: { type: 'text/csv; charset=utf-8', text: true },
  tsv: { type: 'text/tab-separated-values; charset=utf-8', text: true },
  txt: { type: 'text/plain; charset=utf-8', text: true },
  md: { type: 'text/markdown; charset=utf-8', text: true },
  xlsx: { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', part: 'xl/workbook.xml' },
  docx: { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', part: 'word/document.xml' },
  pdf: { type: 'application/pdf', magic: '%PDF-' },
} as const
export type FileKind = keyof typeof KINDS
export const FILE_KINDS = Object.keys(KINDS) as FileKind[]
const isKind = (v: string): v is FileKind => Object.hasOwn(KINDS, v)
const OLD_FORMATS: Record<string, string> = { xls: 'xlsx', xlsm: 'xlsx', xlsb: 'xlsx', doc: 'docx', docm: 'docx' }

// One static statement, so the SQL audit (lib/db/sql-audit.ts) reads it as schema setup; its limits are MAX_NAME,
// FILE_KINDS and MAX_FILE_BYTES written out, and test/tenant-files-2591.test.ts holds them to those constants. content
// is the last column: SQLite reads a column stored after a large value only by walking that value's overflow pages.
export function migrateFiles(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenant_files (
      id         TEXT PRIMARY KEY,
      tenant_id  TEXT NOT NULL,
      seq        INTEGER NOT NULL,
      name       TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 160),
      kind       TEXT NOT NULL CHECK (kind IN ('csv', 'tsv', 'txt', 'md', 'xlsx', 'docx', 'pdf')),
      size       INTEGER NOT NULL CHECK (size BETWEEN 1 AND 5242880),
      sha256     TEXT NOT NULL CHECK (length(sha256) = 64),
      created_at INTEGER NOT NULL,
      content    TEXT NOT NULL,
      UNIQUE (tenant_id, seq)
    );
  `)
}

// Bidirectional overrides and isolates can make "invoice\u202Eslx.exe" read as an .xls file.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

// The name as shown and downloaded: the last segment of any folder path, without control or direction characters or
// leading dots, at most MAX_NAME characters with its extension kept. null when nothing is left.
export function cleanFileName(raw: string): string | null {
  const last = raw.normalize('NFC').split(/[/\\]/).pop() ?? ''
  const name = last.replace(UNSAFE_CHARS, '').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').trim()
  if (!name) return null
  if (name.length <= MAX_NAME) return name
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : ''
  return name.slice(0, MAX_NAME - ext.length) + ext
}

// Entry names from a zip archive's central directory, lowercased because Office part names are case-insensitive (so
// xl/VBAProject.bin is the macro part too), or null when it is not a well-formed archive.
function zipEntries(b: Uint8Array): Set<string> | null {
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength)
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) return null
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]), buf.length - 22)
  if (end < 0 || buf.length - end > 22 + 0xffff) return null
  const count = buf.readUInt16LE(end + 10)
  let at = buf.readUInt32LE(end + 16)
  const names = new Set<string>()
  for (let i = 0; i < count; i++) {
    if (at + 46 > end || buf.readUInt32LE(at) !== 0x02014b50) return null
    const nameLength = buf.readUInt16LE(at + 28), extra = buf.readUInt16LE(at + 30), comment = buf.readUInt16LE(at + 32)
    if (at + 46 + nameLength > end) return null
    names.add(buf.toString('utf8', at + 46, at + 46 + nameLength).toLowerCase())
    at += 46 + nameLength + extra + comment
  }
  return names
}

const utf8 = new TextDecoder('utf-8', { fatal: true })
function isUtf8Text(b: Uint8Array): boolean {
  if (b.includes(0)) return false
  try { utf8.decode(b); return true } catch { return false }
}

export type UploadCheck = { ok: true; name: string; kind: FileKind } | { ok: false; status: 400 | 413 | 415; error: string }
const SUPPORTED = 'dazl keeps spreadsheets and documents: .csv, .tsv, .xlsx, .docx, .pdf, .txt and .md files.'

export function checkUpload(rawName: string, bytes: Uint8Array): UploadCheck {
  const name = cleanFileName(rawName)
  if (!name) return { ok: false, status: 400, error: 'The file needs a name.' }
  if (bytes.length === 0) return { ok: false, status: 400, error: 'That file is empty.' }
  if (bytes.length > MAX_FILE_BYTES) return { ok: false, status: 413, error: FILE_TOO_BIG }
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  if (Object.hasOwn(OLD_FORMATS, ext)) return { ok: false, status: 415, error: `Save it as a .${OLD_FORMATS[ext]} file first: dazl does not keep .${ext} files. ${SUPPORTED}` }
  if (!isKind(ext)) return { ok: false, status: 415, error: SUPPORTED }
  const spec: { text?: true; part?: string; magic?: string } = KINDS[ext]
  const matches = spec.text ? isUtf8Text(bytes)
    : spec.magic ? Buffer.from(bytes.subarray(0, spec.magic.length)).toString('latin1') === spec.magic
      : (entries => !!entries && entries.has('[content_types].xml') && entries.has(spec.part!) && !entries.has('xl/vbaproject.bin') && !entries.has('word/vbaproject.bin'))(zipEntries(bytes))
  if (matches) return { ok: true, name, kind: ext }
  if (spec.text) return { ok: false, status: 415, error: `That file is not UTF-8 text. Save it as "CSV UTF-8" or plain UTF-8 text and upload it again.` }
  return { ok: false, status: 415, error: `That file is not a .${ext} file, whatever its name says. ${SUPPORTED}` }
}

export interface FileInfo { id: string; name: string; kind: FileKind; size: number; created_at: number }
export interface FileSpace { files: FileInfo[]; used_bytes: number; max_bytes: number; max_file_bytes: number; max_files: number }
const COLUMNS = 'id, name, kind, size, created_at'
const info = (r: FileInfo): FileInfo => ({ id: r.id, name: r.name, kind: r.kind, size: Number(r.size), created_at: Number(r.created_at) })

export async function listFiles(db: Db, tenantId: string): Promise<FileSpace> {
  const rows = await db.all<FileInfo>(`SELECT ${COLUMNS} FROM tenant_files WHERE tenant_id = ? ORDER BY seq DESC`, [tenantId])
  const files = rows.map(info)
  return { files, used_bytes: files.reduce((n, f) => n + f.size, 0), max_bytes: MAX_WORKSPACE_BYTES, max_file_bytes: MAX_FILE_BYTES, max_files: MAX_FILES }
}

export type SaveResult = { ok: true; file: FileInfo } | { ok: false; status: 413; error: string }

// The workspace's allowance is checked and the row written in one transaction, under a per-workspace lock on Postgres
// (SQLite's write transaction already runs one at a time), so two uploads at once cannot both fit into the last space.
export async function saveFile(db: Db, tenantId: string, upload: { name: string; kind: FileKind; bytes: Uint8Array }, now = Math.floor(Date.now() / 1000)): Promise<SaveResult> {
  const id = randomBytes(12).toString('hex')
  const size = upload.bytes.length
  const sha256 = createHash('sha256').update(upload.bytes).digest('hex')
  const content = Buffer.from(upload.bytes).toString('base64')
  return db.tx(function* (t) {
    if (t.kind === 'pg') yield* t.get("SELECT pg_advisory_xact_lock(hashtextextended('tenant_files:' || ?, 0)) AS x", [tenantId])
    const used = (yield* t.get<{ n: number; bytes: number | null; top: number | null }>('SELECT count(*) AS n, sum(size) AS bytes, max(seq) AS top FROM tenant_files WHERE tenant_id = ?', [tenantId]))!
    if (Number(used.n) >= MAX_FILES) return { ok: false as const, status: 413 as const, error: `This workspace already keeps ${MAX_FILES} files. Delete one to make room.` }
    if (Number(used.bytes ?? 0) + size > MAX_WORKSPACE_BYTES) return { ok: false as const, status: 413 as const, error: `This workspace keeps up to ${MAX_WORKSPACE_BYTES / 1024 / 1024} MB of files and this one does not fit. Delete a file to make room.` }
    yield* t.run('INSERT INTO tenant_files (id, tenant_id, seq, name, kind, size, sha256, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, tenantId, Number(used.top ?? 0) + 1, upload.name, upload.kind, size, sha256, content, now])
    return { ok: true as const, file: { id, name: upload.name, kind: upload.kind, size, created_at: now } }
  })
}

// One of the workspace's own files, or null. A stored file whose bytes no longer match its checksum is an error, never
// served.
export async function readFile(db: Db, tenantId: string, id: string): Promise<{ file: FileInfo; bytes: Buffer } | null> {
  const r = await db.get<FileInfo & { sha256: string; content: string }>(`SELECT ${COLUMNS}, sha256, content FROM tenant_files WHERE id = ? AND tenant_id = ?`, [id, tenantId])
  if (!r) return null
  const bytes = Buffer.from(r.content, 'base64')
  if (createHash('sha256').update(bytes).digest('hex') !== r.sha256) throw new Error(`tenant_files ${id}: stored bytes do not match their checksum`)
  return { file: info(r), bytes }
}

export async function deleteFile(db: Db, tenantId: string, id: string): Promise<FileInfo | null> {
  return db.tx(function* (t) {
    const r = yield* t.get<FileInfo>(`SELECT ${COLUMNS} FROM tenant_files WHERE id = ? AND tenant_id = ?`, [id, tenantId])
    if (!r) return null
    yield* t.run('DELETE FROM tenant_files WHERE id = ? AND tenant_id = ?', [id, tenantId])
    return info(r)
  })
}

// A download: always an attachment, in the type dazl chose for the extension, and never run as a page if a browser
// ignores both (sandbox). The plain filename keeps only printable ASCII; filename* carries the whole name, with the
// characters encodeURIComponent leaves alone but RFC 5987 does not allow (' ( ) * !) encoded too.
export function downloadHeaders(file: FileInfo): Record<string, string> {
  const plain = file.name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const full = encodeURIComponent(file.name).replace(/['()*!]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return {
    'content-type': KINDS[file.kind].type,
    'content-disposition': `attachment; filename="${plain}"; filename*=UTF-8''${full}`,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "sandbox; default-src 'none'",
    'cache-control': 'private, no-store',
  }
}
