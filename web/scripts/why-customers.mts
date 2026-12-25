// npm run why:customers [-- --days 30]: how far customers get from sign-up to a reply, and what stops them (lib/evals/customer-why.ts).
// Read-only. Runs on the host with the app's store, like scripts/activation-report.mts: DATABASE_URL (Postgres) or DB_PATH (SQLite) for
// accounts; searches, leads and mail are read on the SQLite store. Exit status 1 when the store could not be read.
import { getDb, sqliteDb } from '../lib/db/client.ts'
import { getAuthDb } from '../lib/db/sqlite-store.ts'
import { customerReport, readCustomers } from '../lib/evals/customer-why.ts'

const args = process.argv.slice(2)
const days = args.length === 0 ? 30 : args.length === 2 && args[0] === '--days' && /^\d{1,4}$/.test(args[1]) ? Number(args[1]) : 0
if (days < 1 || days > 3650) { console.error('usage: npm run why:customers -- [--days 1..3650]'); process.exit(2) }
try {
  console.log(customerReport(await readCustomers(await getDb(), sqliteDb(getAuthDb()), { now: Math.floor(Date.now() / 1000), days })))
  process.exit(0)
} catch {
  console.error('Customer report unavailable. Check DB_PATH or DATABASE_URL and that this release has migrated the store.')
  process.exit(1)
}
