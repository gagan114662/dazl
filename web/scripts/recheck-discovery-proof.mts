// Use the configured DB_PATH or DATABASE_URL. With no --execute, report counts without writing lead holds. A SQLite file is
// then opened read-only; on DATABASE_URL the dry run is read-only by what it runs (SELECTs), not by the connection.
import { parseArgs } from 'node:util'
import Database from 'better-sqlite3'
import { pgDb, sqliteDb } from '../lib/db/client.ts'
import { recheckDiscoveryProof } from '../lib/proof-backfill.ts'

const { values } = parseArgs({ options: {
  tenant: { type: 'string' }, 'all-tenants': { type: 'boolean' }, execute: { type: 'boolean' },
} })
const tenant = values.tenant?.trim()
const allTenants = values['all-tenants'] === true
const databaseUrl = process.env.DATABASE_URL
const dbPath = process.env.DB_PATH
if (!!tenant === allTenants || (!dbPath && !databaseUrl)) {
  console.error('Pass either --tenant <workspace-id> or --all-tenants and set DB_PATH or DATABASE_URL.')
  process.exit(2)
}

const execute = values.execute === true
const db = databaseUrl
  ? pgDb({ connectionString: databaseUrl })
  : sqliteDb(new Database(dbPath!, { readonly: !execute, fileMustExist: true }))
try {
  const workspaces = tenant ? [{ user_id: tenant }] : await db.all<{ user_id: string }>(
    `SELECT DISTINCT j.user_id FROM scan_jobs j JOIN leads l ON l.scan_job_id = j.id
     WHERE j.status = 'done' AND l.source_kind = 'discover' AND l.quarantined_at IS NULL AND l.evidence_purged_at IS NULL`,
  )
  const total = { checked: 0, quarantined: 0, confirmed_gone: 0, blocked: 0, unnamed: 0 }
  for (const workspace of workspaces) {
    const counts = await recheckDiscoveryProof(db, { tenantId: workspace.user_id, execute })
    for (const key of ['checked', 'quarantined', 'confirmed_gone', 'blocked', 'unnamed'] as const) total[key] += counts[key]
  }
  console.log(JSON.stringify({ dryRun: !execute, ...total }))
} catch (error) {
  // the kind of failure only: a message can carry a row's contents
  console.error(`Discovery proof recheck stopped (${error instanceof Error ? error.name : 'error'}). It is safe to run again.`)
  process.exitCode = 1
} finally {
  await db.close()
}
