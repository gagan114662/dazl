import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { sqliteTransaction } from '../lib/db/client.ts'
import { recordInlineVerificationStep } from '../lib/scan/enrichment.ts'
test('actual inline verification times are attached only to the same tenant and completed attempt',()=>{
 const db=new Database(':memory:');db.exec("CREATE TABLE scan_jobs(id TEXT,user_id TEXT,status TEXT,attempts INTEGER,enrich_started_at INTEGER,enrich_finished_at INTEGER);INSERT INTO scan_jobs VALUES('job','owner','running',2,NULL,NULL)")
 assert.equal(sqliteTransaction(db, t => recordInlineVerificationStep(t,'job','owner',2,10,15)),0)
 db.prepare('UPDATE scan_jobs SET status=?').run('done')
 assert.equal(sqliteTransaction(db, t => recordInlineVerificationStep(t,'job','other',2,10,15)),0)
 assert.equal(sqliteTransaction(db, t => recordInlineVerificationStep(t,'job','owner',1,10,15)),0)
 assert.equal(sqliteTransaction(db, t => recordInlineVerificationStep(t,'job','owner',2,15,10)),0)
 assert.equal(sqliteTransaction(db, t => recordInlineVerificationStep(t,'job','owner',2,10,15)),1)
 assert.deepEqual(db.prepare('SELECT enrich_started_at,enrich_finished_at FROM scan_jobs').get(),{enrich_started_at:10,enrich_finished_at:15})
 db.close()
})
