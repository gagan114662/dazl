// Owner rule (2026-12-12): a search that is stopped after it has saved leads is a finished search with a partial result, never a
// failed one. Its leads stay, it reads "Stopped early", and it says the result is partial. A search stopped before it saved
// anything is still a cancelled one.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { sqliteDb } from '../lib/db/client.ts'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import * as S from '../lib/scan/store-db.ts'
import * as Legacy from '../lib/scan/store.ts'
import { scanOutcome } from '../lib/scan/scan-outcome.ts'
import { doneNotice } from '../lib/scan/done-notice.ts'
import { showsCostLine } from '../lib/scan/cost-line.ts'
const A='a'.repeat(32),T0=1_800_000_000
const setup=()=>{const raw=new Database(':memory:');migrateAllSqlite(raw);return {raw,db:sqliteDb(raw)}}
const running=async(db:ReturnType<typeof sqliteDb>,leads:number)=>{
 const id=await S.createJob(db,A,{business_name:'Biz',industry:'bakery',location:'Oakville'},null,T0)
 await db.run("UPDATE scan_jobs SET status='running',attempts=1,claimed_at=?,enrich_started_at=? WHERE id=?",[T0,T0,id])
 for(let i=0;i<leads;i++)await db.run("INSERT INTO leads (id,scan_job_id,company,signal,source_url) VALUES (?,?,?,'s',?)",[id.slice(0,20)+i,id,'Co '+i,'https://e.example/'+i])
 return id
}
test('stopping a search that has saved leads finishes it as done with a partial result; its leads stay',async()=>{
 const {db}=setup(),id=await running(db,2)
 assert.deepEqual(await S.cancelJob(db,A,id,T0+900),{ok:true,was_running:true,kept_leads:2})
 const j=(await S.getJob(db,A,id))!
 assert.deepEqual([j.status,j.error,Number(j.finished_at),Number(j.lead_count)],['done','stopped_early',T0+900,2])
 assert.equal(Number((j as unknown as {enrich_finished_at:number}).enrich_finished_at),T0+900,'no step is left looking unfinished')
 const o=scanOutcome(j as never)
 assert.equal(o.kind,'leads');assert.match(o.label,/^Stopped early - 2 leads kept$/);assert.ok(o.partial)
 const notice=doneNotice({status:j.status,error:j.error,lead_count:2,outcome:o})
 assert.equal(notice?.kind,'partial');assert.match(notice!.detail!,/stopped before it finished/i)
 assert.equal(showsCostLine(j.status,null),true,'a finished search shows its cost')
 assert.deepEqual(await S.cancelJob(db,A,id,T0+901),{ok:false,reason:'already_finished'})
})
test('stopping a search that saved nothing is still cancelled, and one lead reads in the singular',async()=>{
 const {db}=setup(),none=await running(db,0)
 assert.deepEqual(await S.cancelJob(db,A,none,T0+30),{ok:true,was_running:true})
 const j=(await S.getJob(db,A,none))!;assert.deepEqual([j.status,j.error],['failed','cancelled'])
 const one=await running(db,1);await S.cancelJob(db,A,one,T0+30)
 assert.match(scanOutcome((await S.getJob(db,A,one)) as never).label,/^Stopped early - 1 lead kept$/)
})
test('the store the runner uses agrees',()=>{
 const raw=new Database(':memory:');migrateAllSqlite(raw)
 const id='c'.repeat(24)
 raw.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts) VALUES(?,?,'Biz','bakery','Oakville','running',1)").run(id,A)
 raw.prepare("INSERT INTO leads (id,scan_job_id,company,signal,source_url) VALUES ('l1',?,'Co','s','https://e.example/1')").run(id)
 assert.deepEqual(Legacy.cancelJob(raw,A,id),{ok:true,was_running:true,kept_leads:1})
 const j=raw.prepare('SELECT status,error FROM scan_jobs WHERE id=?').get(id) as {status:string;error:string}
 assert.deepEqual([j.status,j.error],['done','stopped_early'])
})
