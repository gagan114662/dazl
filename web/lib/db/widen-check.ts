// A CHECK written into a table's definition cannot be altered in SQLite. Widening one changes no stored row, so the definition text
// is edited in place (the procedure SQLite documents for this case), inside one transaction, and only when the old text is found
// exactly once. The schema is re-read and checked after. Returns whether the table was changed: false means the table does not
// exist, already carries the new text, or carries neither, and nothing was touched.
import type Database from 'better-sqlite3'

export function widenStoredCheck(db: Database.Database, table: string, before: string, after: string): boolean {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string } | undefined
  if (!row || row.sql.split(before).length !== 2) return false
  const version = Number(db.pragma('schema_version', { simple: true }))
  db.unsafeMode(true)
  try {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.pragma('writable_schema = ON')
      db.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = ?").run(before, after, table)
      db.pragma(`schema_version = ${version + 1}`)
      db.pragma('writable_schema = OFF')
      db.exec('COMMIT')
    } catch (e) { db.pragma('writable_schema = OFF'); db.exec('ROLLBACK'); throw e }
  } finally { db.unsafeMode(false) }
  const check = db.pragma('integrity_check', { simple: true })
  if (check !== 'ok') throw new Error(`${table}: integrity check failed after widening a stored CHECK: ${String(check)}`)
  return true
}
