import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import * as runner from '../lib/scan/runner.ts'
import { measureCase } from '../scripts/matrix-score.mts'
// Module functions reached by name in a test: called with fixture rows, and what they return is not read.
type Internal = (...args: unknown[]) => unknown
const seed=()=>{
 const db=new Database(':memory:');migrateAllSqlite(db)
 db.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts,query) VALUES('job-a','owner-a','Buyer search','offices','Oakville','running',1,'offices Oakville')").run()
 const job={id:'job-a',user_id:'owner-a',attempts:1,query:'offices Oakville',icp:null,csv_domain:null}
 const lead={company:'Buyer Offices',domain:'buyer.example',person:'Dana Ruiz',title:'Office Manager',person_source_url:'https://buyer.example/team',email:'dana.ruiz@buyer.example',email_source_url:'https://buyer.example/team',linkedin_url:null,signal:'Runs weekly catered breakfasts for forty office staff.',why:'Runs weekly catered breakfasts for forty office staff.',evidence_url:'https://buyer.example/about',evidence_quote:'Buyer Offices runs weekly catered breakfasts for forty office staff.',confidence:'medium',proof:'confirmed',proof_read_by:'dazl',signal_seen:true,quote_on_page:true,claim_lacks:[],date:null,date_source:null,date_on_page:false}
 return {db,job,lead}
}
test('a verified lead is saved while the scan is still running, with its buyer contact',()=>{
 const fn=(runner as unknown as Record<string, Internal>).streamDiscoveryLeadProgress
 assert.equal(typeof fn,'function','the running search needs an incremental writer')
 const {db,job,lead}=seed();fn(db,job,lead)
 assert.equal(db.prepare('SELECT count(*) n FROM leads').pluck().get(),1)
 assert.deepEqual(db.prepare('SELECT status,finished_at FROM scan_jobs').get(),{status:'running',finished_at:null})
 assert.equal(db.prepare("SELECT count(*) n FROM lead_enrichments WHERE connector='discover' AND kind IN ('person','email')").pluck().get(),2)
 fn(db,job,lead)
 assert.equal(db.prepare('SELECT count(*) n FROM leads').pluck().get(),1,'repeated progress must not duplicate a lead')
 assert.equal(db.prepare("SELECT count(*) n FROM lead_enrichments WHERE connector='discover' AND kind IN ('person','email')").pluck().get(),2)
 db.close()
})
test('a stale attempt or another tenant cannot save progress, and unverified prospects are not published',()=>{
 const fn=(runner as unknown as Record<string, Internal>).streamDiscoveryLeadProgress
 assert.equal(typeof fn,'function')
 for(const change of [{attempts:2},{user_id:'owner-b'}]){
  const {db,job,lead}=seed();assert.throws(()=>fn(db,{...job,...change},lead));assert.equal(db.prepare('SELECT count(*) n FROM leads').pluck().get(),0);db.close()
 }
 const {db,job,lead}=seed();fn(db,job,{...lead,proof:'unseen',signal_seen:false});assert.equal(db.prepare('SELECT count(*) n FROM leads').pluck().get(),0);db.close()
})
test('a merely listed buyer is not prematurely published as source-verified',()=>{
 const fn=(runner as unknown as Record<string, Internal>).streamDiscoveryLeadProgress
 const {db,job,lead}=seed();fn(db,job,{...lead,proof:'listed'});assert.equal(db.prepare('SELECT count(*) FROM leads').pluck().get(),0);db.close()
})

test('a contact accepted on an own-name email alone is saved as "contact found, role not confirmed", never with a role',()=>{
 const fn=(runner as unknown as Record<string, Internal>).streamDiscoveryLeadProgress
 const {db,job,lead}=seed();fn(db,job,{...lead,title:null,contact_research:{reason:'own_name_email_role_unconfirmed',pages_read:1,team_pages_read:1,linkedin_match:false}})
 const rows=db.prepare("SELECT kind,value,label FROM lead_enrichments WHERE connector='discover' ORDER BY kind").all() as Array<{kind:string;value:string;label:string}>
 assert.deepEqual(rows.find(r=>r.kind==='person'),{kind:'person',value:'Dana Ruiz',label:'contact found, role not confirmed'})
 assert.match(rows.find(r=>r.kind==='contact_research')!.value,/role not confirmed/i)
 assert.equal(rows.find(r=>r.kind==='email')!.value,'dana.ruiz@buyer.example')
 db.close()
})
test('the lead row says role not confirmed for a discovered person with no title, and is unchanged for one with a title',async()=>{
 const {personBasis}=await import('../lib/people/lead-person.ts')
 const base={name:'Dana Ruiz',linkedin:null,source:'https://buyer.example/team',via:'named on a public page',current:false}
 assert.equal(personBasis({...base,title:''}),'contact found, role not confirmed')
 assert.equal(personBasis({...base,title:'Office Manager'}),'named on a public page, not verified as current')
})

// A company is shown as soon as its proof page is read; its contact arrives when the research ends, on the SAME lead.
test('a lead shown early gains its contact when the research ends: one lead, named, with the person and the email',()=>{
 const fn=(runner as unknown as Record<string, Internal>).streamDiscoveryLeadProgress
 const {db,job,lead}=seed()
 fn(db,job,{...lead,person:null,title:null,person_source_url:null,email:null,email_source_url:null})
 assert.deepEqual(db.prepare('SELECT count(*) n, max(name) name FROM leads').get(),{n:1,name:''})
 fn(db,job,lead)
 assert.equal(db.prepare('SELECT count(*) n FROM leads').pluck().get(),1,'still one lead')
 assert.equal(db.prepare('SELECT name FROM leads').pluck().get(),'Dana Ruiz','the lead now carries the person')
 assert.equal(db.prepare("SELECT count(*) n FROM lead_enrichments WHERE connector='discover' AND kind IN ('person','email')").pluck().get(),2)
 db.close()
})
test('a lead shown early and then ruled out is taken back with everything stored for it; a lead the person acted on is never removed',()=>{
 const fns=runner as unknown as Record<string, Internal>
 const show=fns.streamDiscoveryLeadProgress,withdraw=fns.withdrawDiscoveryLead
 assert.equal(typeof withdraw,'function','the running search needs a way to take an early lead back')
 const early=(l:object):object=>{return {...l,person:null,title:null,person_source_url:null,email:null,email_source_url:null}};
 {const {db,job,lead}=seed();show(db,job,early(lead));withdraw(db,job,early(lead))
  assert.equal(db.prepare('SELECT count(*) n FROM leads').pluck().get(),0);assert.equal(db.prepare('SELECT count(*) n FROM lead_enrichments').pluck().get(),0)
  withdraw(db,job,early(lead));db.close()}
 {const {db,job,lead}=seed();show(db,job,early(lead));show(db,job,{...lead,company:'Other Offices',evidence_url:'https://other.example/about'})
  withdraw(db,job,early(lead));assert.deepEqual(db.prepare('SELECT company FROM leads').pluck().all(),['Other Offices'],'only the named lead goes');db.close()}
 for(const act of ["UPDATE leads SET human_confirmed_at=1","UPDATE leads SET quarantined_at=1"]){
  const {db,job,lead}=seed();show(db,job,early(lead));db.prepare(act).run();withdraw(db,job,early(lead))
  assert.equal(db.prepare('SELECT count(*) n FROM leads').pluck().get(),1,act);db.close()}
 {const {db,job,lead}=seed();show(db,job,lead);withdraw(db,job,early(lead));assert.equal(db.prepare('SELECT count(*) n FROM leads').pluck().get(),1,'a lead that already carries a contact is not an early lead');db.close()}
 for(const change of [{attempts:2},{user_id:'owner-b'}]){const {db,job,lead}=seed();show(db,job,early(lead));assert.throws(()=>withdraw(db,{...job,...change},early(lead)));assert.equal(db.prepare('SELECT count(*) n FROM leads').pluck().get(),1);db.close()}
})
// A company shown before its research is "still researching": it says so on the lead, and the words go when the research ends.
test('a lead shown early says it is still being researched; the research result replaces those words',()=>{
 const show=(runner as unknown as Record<string, Internal>).streamDiscoveryLeadProgress
 const {db,job,lead}=seed()
 const research=()=>db.prepare("SELECT value FROM lead_enrichments WHERE connector='discover' AND kind='contact_research'").pluck().all()
 show(db,job,{...lead,person:null,title:null,person_source_url:null,email:null,email_source_url:null,contact_research:undefined})
 assert.deepEqual(research(),['Still researching this company'])
 show(db,job,{...lead,contact_research:{reason:'verified_work_email',pages_read:1,team_pages_read:1,linkedin_match:false}})
 assert.deepEqual(research(),['Named buyer’s work email verified'])
 db.close()
})
test('the final proof sentence and its event day replace the early claim together on the same lead', t => {
 const show=(runner as unknown as Record<string, Internal>).streamDiscoveryLeadProgress
 const {db,job,lead}=seed()
 t.after(()=>db.close())
 const early={...lead,person:null,title:null,person_source_url:null,email:null,email_source_url:null}
 const contact_research={reason:'verified_work_email',pages_read:2,team_pages_read:1,linkedin_match:false}
 const day='2026-10-14', sentence='Buyer Offices opened its new office on 14 October 2026.'
 const event={...lead,signal:sentence,evidence_quote:sentence,date:day,date_source:'page',date_on_page:true,contact_research}
 const result=()=>measureCase(db,job.user_id,job.id,{expect:{location_keywords:[],category_keywords:[]}},new Date('2026-10-15T12:00:00Z'))
 const proof=()=>db.prepare('SELECT id, signal, evidence_excerpt, event_date, date_status, event_date_proof, event_date_proof_note, timing_note, intent FROM leads').all()
 show(db,job,early)
 const id=db.prepare('SELECT id FROM leads').pluck().get()
 assert.equal(result().dated_pct,0)
 show(db,job,event)
 assert.deepEqual(proof(),[{id,signal:sentence,evidence_excerpt:sentence,event_date:day,date_status:'verified',event_date_proof:'page_bound',
   event_date_proof_note:'the date is printed on the proof page',timing_note:null,intent:4}])
 assert.equal(result().dated_pct,100)
 show(db,job,{...lead,contact_research})
 assert.deepEqual(proof(),[{id,signal:lead.signal,evidence_excerpt:lead.evidence_quote,event_date:null,date_status:'undated',
   event_date_proof:null,event_date_proof_note:null,timing_note:null,intent:3}])
 assert.equal(result().dated_pct,0,'a different quote from the same URL cannot retain the old date')
 db.prepare('UPDATE leads SET human_confirmed_at=1 WHERE scan_job_id=?').run(job.id)
 const confirmed=proof()
 show(db,job,event)
 assert.deepEqual(proof(),confirmed,'a person has already confirmed the earlier claim')
})
// Owner rule (2026-12-12): a researched company whose source page was read and names it, but whose proof sentence did not pass
// the check, is kept for the person's review as "proof weak" the moment its research ends, with any contact that was verified.
// It is never shown as a verified lead, and a company the research ruled out is still not kept.
test('a researched company with a real source but a weak proof sentence is kept for review at once, with its verified contact',()=>{
 const show=(runner as unknown as Record<string, Internal>).streamDiscoveryLeadProgress
 const {db,job,lead}=seed()
 const weak={...lead,signal_seen:false,contact_research:{reason:'buyer_evidence_not_verified',pages_read:2,team_pages_read:1,linkedin_match:false}}
 show(db,job,weak)
 assert.equal(db.prepare('SELECT count(*) FROM leads WHERE review_reason IS NULL').pluck().get(),0,'not a verified lead')
 const held=db.prepare('SELECT company,review_reason,source_url FROM leads').all()
 assert.deepEqual(held,[{company:'Buyer Offices',review_reason:'source_review_required',source_url:'https://buyer.example/about'}])
 show(db,job,weak);assert.equal(db.prepare('SELECT count(*) FROM leads').pluck().get(),1,'once')
 assert.deepEqual(db.prepare("SELECT kind,value FROM lead_enrichments WHERE connector='discover' ORDER BY kind").all().map(r=>(r as {kind:string}).kind),['contact_research','email','person'],'the verified contact and the reason are on it')
 assert.match(db.prepare("SELECT value FROM lead_enrichments WHERE kind='contact_research'").pluck().get() as string,/^Proof weak/)
 for(const out of [{...weak,proof:'unseen'},{...weak,buyer_excluded:'competitor'},{...weak,contact_research:{...weak.contact_research,reason:'buyer_fit_not_established'}},{...weak,contact_research:{...weak.contact_research,reason:'outside_service_area'}},{...weak,contact_research:undefined}]){
  const s=seed();show(s.db,s.job,out);assert.equal(s.db.prepare('SELECT count(*) FROM leads').pluck().get(),0);s.db.close()}
 db.close()
})
// What a finished search holds for the person's review: unconfirmed leads they could confirm by reading the source. A company
// the research ruled out (a competitor, out of area, not a fit) or one with no readable source at all is not one of those.
test('a finished search never puts a ruled-out company or one with no readable source in the review list',()=>{
 const reviewable=(runner as unknown as Record<string, Internal>).reviewableDiscovery
 assert.equal(typeof reviewable,'function')
 const {lead}=seed();const weak={...lead,signal_seen:false}
 const r=(reason:string)=>({reason,pages_read:1,team_pages_read:0,linkedin_match:false})
 assert.equal(reviewable({...weak,contact_research:r('buyer_evidence_not_verified')}),true)
 assert.equal(reviewable(weak),true,'a lead from a search without research is reviewed as before')
 for(const reason of ['competitor_excluded','outside_service_area','buyer_fit_not_established','no_readable_source'])assert.equal(reviewable({...weak,proof:'unseen',contact_research:r(reason)}),false,reason)
 assert.equal(reviewable({...weak,buyer_excluded:'competitor'}),false)
})

test('a company found again on another page of the same search is one lead: the fuller record stays, the bare one goes',()=>{
 const fn=(runner as unknown as Record<string, Internal>).streamDiscoveryLeadProgress
 const count=(db:Database.Database)=>db.prepare('SELECT count(*) n FROM leads').pluck().get()
 // a bare first copy (no person), then the same company with its person on another page: the second replaces the first
 { const {db,job,lead}=seed()
   fn(db,job,{...lead,person:null,title:null,email:null,email_source_url:null,person_source_url:null,evidence_url:'https://buyer.example/news/old'})
   assert.equal(count(db),1)
   fn(db,job,{...lead,company:'BUYER OFFICES'})
   assert.equal(count(db),1,'one lead for one company')
   assert.equal(db.prepare('SELECT name FROM leads').pluck().get(),'Dana Ruiz','the copy with the person is the one kept')
   db.close() }
 // a full first copy, then a bare second: the first stays and nothing is added
 { const {db,job,lead}=seed()
   fn(db,job,lead)
   fn(db,job,{...lead,person:null,title:null,email:null,email_source_url:null,person_source_url:null,evidence_url:'https://buyer.example/news/old'})
   assert.equal(count(db),1);assert.equal(db.prepare('SELECT name FROM leads').pluck().get(),'Dana Ruiz')
   db.close() }
 // a different company is untouched
 { const {db,job,lead}=seed()
   fn(db,job,lead);fn(db,job,{...lead,company:'Harbour Hall',domain:'harbour.example',evidence_url:'https://harbour.example/about'})
   assert.equal(count(db),2);db.close() }
})
