// #1910 acceptance runtime: prod job 0e6a919e's Austin rows through homeReady (the readiness and hold
// pipeline Home's Ready tile and the Leads page share). Runs in a child process with the scan-route loader
// (the '@/lib' alias), like the #1040/#1831 runtimes.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../../lib/db/sqlite-migrations.ts'
import { setScanDb, setUser } from './tenant-route-db.ts'
import { homeReady } from '../../lib/outreach/home-ready.ts'
import { seedAustinJob } from '../fixtures/austin-0e6a919e.ts'

const NOW = Date.parse('2026-11-26T15:00:00Z') / 1000

async function judged() {
  const db = new Database(':memory:'); migrateAllSqlite(db)
  setScanDb(db); setUser({ id: 'A', business_name: 'Acme' })
  seedAustinJob(db, 'A', NOW)
  return homeReady('A', NOW)
}

test('#1910 acceptance: the Austin rows give 0 Ready, each lead held for the reason the pipeline records', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW * 1000 })
  const r = await judged()
  assert.equal(r.ready, 0, 'no Austin lead is Ready today')
  assert.equal(r.judged, 3, 'all three leads are judged')
  const byCompany = new Map(r.companies.map(c => [c.company, c]))
  // The captured rows all needed a source check. It could not supply a missing fit grade or signal date.
  const undated = 'the signal has no date, so its timing is unknown'
  for (const [name, reason] of [
    ['Resplendent Agency', 'profile fit has not been checked yet'],
    ['Zilker Media', undated],
    ['DIGI Search', undated],
  ] as const) {
    const c = byCompany.get(name)
    assert.ok(c, `${name} is judged`)
    assert.equal(c.ready, false, `${name} is held`)
    assert.equal(c.reason, reason, `${name}'s current hold reason`)
  }
})

test('#1910 acceptance target: at least one Austin lead is Ready', { todo: 'expected to fail until the S1, S2 and S3 fixes land (#1910)' }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW * 1000 })
  const r = await judged()
  assert.ok(r.ready >= 1, `expected at least 1 Ready, got ${r.ready}`)
})
