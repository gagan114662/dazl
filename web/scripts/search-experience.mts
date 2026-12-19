// #2326. The interactive POST /api/scan still writes to SQLite during the
// Postgres port. Read the same existing store without running migrations.
// DB_PATH=... node --experimental-strip-types --no-warnings scripts/search-experience.mts
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { searchExperience } from '../lib/ops/search-experience.ts'

try {
  if (!process.env.DB_PATH) throw new Error('missing_path')
  const raw = new Database(process.env.DB_PATH, { readonly: true, fileMustExist: true })
  try {
    const data = await searchExperience(sqliteDb(raw))
    console.log(JSON.stringify(data, null, 2))
    if (!['ok', 'low_volume'].includes(data.alert.state)) process.exitCode = 1
  } finally { raw.close() }
} catch {
  console.error('Search report unavailable. Check DB_PATH and the scan schema.')
  process.exitCode = 2
}
