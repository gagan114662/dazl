import Database from 'better-sqlite3'
import { NextRequest } from 'next/server'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { setDb, sqliteDb } from '../../lib/db/client.ts'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { createQueryJob } from '../../lib/scan/store-db.ts'
import { GET } from '../../app/api/scan/status/route.ts'

const raw = new Database(':memory:')
migrateAllSqlite(raw)
const db = sqliteDb(raw)
setScanDb(raw)
setDb(db)
setUser({ id: 'A', business_name: 'Independent firms' })
const id = await createQueryJob(db, 'A', {
  query: 'Independent firms',
  icp: JSON.stringify({ summary: 'Independent firms', who: [], industries: [], sizes: [], where: [], signals: ['hiring SDRs', 'Eröffnet einen neuen Standort'], exclude: [] }),
  icpReviewed: true,
})
await db.run("UPDATE scan_jobs SET status = 'running' WHERE id = ?", [id])
await db.run("UPDATE scan_jobs SET status = 'done' WHERE id = ?", [id])
const response = await GET(new NextRequest(`http://localhost/api/scan/status?job_id=${id}&passive=1`))
const body = await response.json()
process.stdout.write(JSON.stringify({ status: response.status, body }))
await db.close()
