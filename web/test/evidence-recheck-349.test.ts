import './helpers/geo-seed.ts'   // lane PLACES: the offer grammar lists no cities any more; a city in a request is verified by the place resolver's answer, which this seeds as a live scan has it
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import{readFileSync}from'node:fs'
import {migrateScan,createQueryJob} from '../lib/scan/store.ts'
import {evidenceRecheck} from '../lib/scan/evidence-recheck.ts'
const CRM='CRM setup and outbound sales consulting',SAVED='We sell appointment booking and reminder software to independent dental practices in New York City.'
const QUERY='Find B2B SaaS startups in London, UK that raised seed funding or are hiring their first sales representative in the last 90 days. We sell CRM setup and outbound sales consulting. Exclude agencies, directories and companies outside the UK. Show dated source evidence and founder or head of sales contacts.'
const R='30186dd7f9e343cc618cff1e',C='186fa028f6ed420251177d56',NOW=new Date('2026-10-31T05:00:00Z')
const rev=JSON.parse(readFileSync(new URL('./fixtures/349-revnu-source.json',import.meta.url),'utf8'))
const clera={title:'Sales Development Representative (English-speaking), Associate at',text:"London, United Kingdom. This job is no longer available and isn't accepting applications. Own the English-speaking top of the sales funnel at a seed-stage AI communications software company.",retrievedAt:1793422800}
function setup(){const db=new Database(':memory:');migrateScan(db);db.exec('CREATE TABLE users(id TEXT PRIMARY KEY,sells TEXT,website TEXT)');db.prepare('INSERT INTO users VALUES(?,?,?)').run('u',SAVED,'')
 const job=createQueryJob(db,'u',{query:QUERY});db.prepare("UPDATE scan_jobs SET status='running',seller=?,offer=?,icp=? WHERE id=?").run(SAVED,CRM,JSON.stringify({summary:'London B2B SaaS',who:['founder'],industries:['SaaS'],sizes:[],where:['London','UK'],signals:['seed funding','first sales hiring'],exclude:['agencies'],window_days:90}),job)
 for(const[id,company,source,quote,date,reason]of [[R,'Revnu','https://www.saasrise.com/deals/ai-sales-startup-revnu-raises-us30m-26m-to-build-team-and-accelerate-international-growth-bef3a306-10e4-4880-baf1-1c7eab95dfc1','AI sales startup Revnu secured US$3.0 million (€2.6 million) in a venture round on Oct. 1, 2026, led by NPIF II – PXN Equity Finance and joined by Y Combinator.','2026-10-01','counterparty_signal'],[C,'Clera','https://startup.jobs/sales-development-representative-english-speaking-associate-clera-10390648','Own the English-speaking top of the sales funnel at a seed-stage AI communications software company',null,'blocked_by_site']])db.prepare('INSERT INTO leads(id,scan_job_id,company,signal,source_url,evidence_excerpt,event_date,review_reason) VALUES(?,?,?,?,?,?,?,?)').run(id,job,company,company==='Clera'?'Is hiring a Sales Development Representative':'Raised seed funding',source,quote,date,reason)
 return {db,job}}
const snapshot=(db:Database.Database)=>db.prepare('SELECT * FROM leads').all()
test('original same-play recheck reports Revnu mismatch and Clera closure with query/CRM and holds unchanged',async()=>{
 const{db}=setup(),before=snapshot(db),jobs=db.prepare('SELECT * FROM scan_jobs').all(),profile=db.prepare('SELECT * FROM users').all()
 const r=await evidenceRecheck(db,'u',R,async()=>rev,NOW),c=await evidenceRecheck(db,'u',C,async()=>clera,NOW)
 assert.equal(r?.checks?.place,'mismatch');assert.equal(r?.offer,CRM);assert.equal(r?.query,QUERY);assert.equal(c?.checks?.closed_job?.marker,'This job is no longer available');assert.equal(c?.checks?.window,'undated')
 for(const p of [r,c]){assert.equal(p?.can_draft,false);assert.equal(p?.model_call,false);assert.equal(p?.search_call,false);assert.equal(p?.eligibility_changed,false)}
 assert.deepEqual(snapshot(db),before);assert.deepEqual(db.prepare('SELECT * FROM scan_jobs').all(),jobs);assert.deepEqual(db.prepare('SELECT * FROM users').all(),profile)
})
test('tenant isolation, missing reviewed profile and unresolved offer refuse before network',async()=>{const{db,job}=setup();let calls=0;const f=async()=>{calls++;return rev}
 assert.equal(await evidenceRecheck(db,'other',R,f,NOW),null)
 db.prepare('UPDATE scan_jobs SET icp=NULL WHERE id=?').run(job);assert.equal((await evidenceRecheck(db,'u',R,f,NOW))?.status,'not_checked');assert.equal(calls,0)
 db.prepare('UPDATE scan_jobs SET offer=NULL WHERE id=?').run(job);assert.equal((await evidenceRecheck(db,'u',R,f,NOW))?.status,'not_checked');assert.equal(calls,0)
})
test('changed offer, targeting or lead while fetching invalidates result',async()=>{for(const change of ['offer','icp','lead']){const{db,job}=setup();const result=await evidenceRecheck(db,'u',R,async()=>{if(change==='lead')db.prepare("UPDATE leads SET evidence_excerpt='changed' WHERE id=?").run(R);else db.prepare(`UPDATE scan_jobs SET ${change}=? WHERE id=?`).run('changed',job);return rev},NOW);assert.equal(result?.status,'not_checked');assert.equal(result?.checks,null)}})
test('unreadable sources stay unknown and storage read errors propagate without fallback',async()=>{const{db}=setup(),before=snapshot(db);const p=await evidenceRecheck(db,'u',R,async()=>({fail:'blocked'}),NOW);assert.equal(p?.status,'unreadable');assert.equal(p?.checks,null);assert.deepEqual(snapshot(db),before);db.close();await assert.rejects(evidenceRecheck(db,'u',R,async()=>rev,NOW))})
test('in-window quote alone cannot make identity/contact/fit or drafting claims',async()=>{
 const{db}=setup(),before=snapshot(db)
 assert.match(rev.text,/rooted in Manchester/)
 const londonText=rev.text.replaceAll('Manchester','London')
 assert.notEqual(londonText,rev.text);assert.doesNotMatch(londonText,/Manchester/)
 const p=await evidenceRecheck(db,'u',R,async()=>({...rev,text:londonText}),NOW)
 assert.equal(p?.status,'checked');assert.equal(p?.checks?.place,'agrees');assert.notEqual(p?.checks?.place,'mismatch');assert.equal(p?.checks?.window,'inside')
 assert.equal(p?.can_draft,false);assert.equal(p?.eligibility_changed,false);assert.match(p!.reasons.join(' '),/does not verify identity, contact, fit/);assert.deepEqual(snapshot(db),before)
})
test('dental control keeps its own recorded offer, profile and original London state',async()=>{const{db}=setup();const dental=createQueryJob(db,'u',{query:'Find independent dental practices in New York City. We sell appointment booking and reminder software.'});db.prepare("UPDATE scan_jobs SET status='running',seller=?,icp=? WHERE id=?").run(SAVED,JSON.stringify({summary:'Dental NYC',who:[],industries:['dental'],sizes:[],where:['New York City'],signals:['opening'],exclude:[]}),dental);const id='d'.repeat(24);db.prepare('INSERT INTO leads(id,scan_job_id,company,signal,source_url,evidence_excerpt,review_reason) VALUES(?,?,?,?,?,?,?)').run(id,dental,'Smile Dental','Opened a new location','https://smile.example/news','Smile Dental opened a new location in New York City.','quote_unconfirmed');const before=snapshot(db),jobs=db.prepare('SELECT * FROM scan_jobs').all();const p=await evidenceRecheck(db,'u',id,async()=>({title:'Smile Dental',text:'Smile Dental opened a new location in New York City. '+'Additional clinic information. '.repeat(10),retrievedAt:1}),NOW);assert.equal(p?.offer,SAVED);assert.deepEqual(snapshot(db),before);assert.deepEqual(db.prepare('SELECT * FROM scan_jobs').all(),jobs)})
test('event date claimed without company-event binding remains undated despite a recent publication label',async()=>{const{db}=setup();const p=await evidenceRecheck(db,'u',R,async()=>({...rev,text:'Published Oct. 1, 2026. Revnu raised funding in London, UK. '+'More information. '.repeat(20),published:'2026-10-01'}),NOW);assert.equal(p?.checks?.event_date_bound,false);assert.equal(p?.checks?.window,'undated');assert.equal(p?.can_draft,false)})
