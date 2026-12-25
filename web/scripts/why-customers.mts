// npm run why:customers [-- --days 30]: how far customers get from sign-up to a reply, and what stops them (lib/evals/customer-why.ts).
// Read-only: it opens the SQLite store that exists and never migrates or creates one. Run it on the host with the app's environment
// (DB_PATH, and the test-account and access settings). With DATABASE_URL set, accounts are read from Postgres. Exit status 1 when the
// store could not be read.
import Database from 'better-sqlite3'
import { getDb, sqliteDb } from '../lib/db/client.ts'
import { customerReport, readCustomers } from '../lib/evals/customer-why.ts'

const args = process.argv.slice(2)
const days = args.length === 0 ? 30 : args.length === 2 && args[0] === '--days' && /^\d{1,4}$/.test(args[1]) ? Number(args[1]) : 0
if (days < 1 || days > 3650) { console.error('usage: npm run why:customers -- [--days 1..3650]'); process.exit(2) }
try {
  if (!process.env.DB_PATH) throw new Error('missing_path')
  const scan = sqliteDb(new Database(process.env.DB_PATH, { readonly: true, fileMustExist: true }))
  const app = process.env.DATABASE_URL ? await getDb() : scan
  console.log(customerReport(await readCustomers(app, scan, { now: Math.floor(Date.now() / 1000), days })))
  process.exit(0)
} catch {
  console.error('Customer report unavailable. Check that DB_PATH (and DATABASE_URL, if set) is the live store and that its release has migrated it.')
  process.exit(1)
}
