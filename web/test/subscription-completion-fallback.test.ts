// A local validation failure can be retried. A missing provider receipt keeps
// the reservation and stops the search, including any pending retry.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

process.env.HERMES_GATEWAY_URL='http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL='http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN='fixture-service-token-only'
process.env.DAZL_BUYER_RESEARCH_AGENT='1'
process.env.DAZL_HERMES_SEARCH='1'
process.env.DAZL_SEARCH_RESEARCH_PARALLEL='1'
process.env.HERMES_COMPLETION_BACKOFF_MS='1'
// This test scripts every model request by its prompt; the fit-and-area question (test/p1-fit-precheck.test.ts) is tested on its own.
process.env.DAZL_BUYER_FIT_CHECK='0'
const A='a'.repeat(32)
process.env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS=A
const { runHermesDiscovery }=await import('../lib/search/hermes-search.ts')
const { runWithScanSpend, scanCapConfig, scanSpendCalls }=await import('../lib/scan/spend-cap.ts')
const contract={completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true}
const answered=(text:unknown)=>Response.json({text:JSON.stringify(text),model:'claude-sonnet-4-6',usage:{input_tokens:100,output_tokens:50,cache_creation_input_tokens:0,cache_read_input_tokens:0}})

for(const scenario of [
 {name:'a local rejection settles at zero without discarding another company',status:400,error:'invalid_completion',attempts:2},
 {name:'a legacy research outage interrupts the queue without retrying',status:502,error:'completion_unavailable',attempts:1},
 {name:'a native gateway failure after dispatch keeps the reservation and is never retried',status:502,error:'accounting_uncertain',attempts:1}
] as const)test(scenario.name,async()=>{
 const raw=new Database(':memory:');migrateAllSqlite(raw);const db=sqliteDb(raw),job='refusal-no-charge'
 await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,'Bakery','food','Oakville','running',1)",[job,A])
 const docs=Array.from({length:2},(_,i)=>({url:`https://zero${i}.fixture.test/team`,title:`Zero ${i} Offices`,snippet:`Zero ${i} Offices operates an Oakville office for forty staff.`}))
 const rejectedDoc = scenario.error === 'completion_unavailable' ? docs[1] : docs[0]
 const real=globalThis.fetch;let rejected=0
 const refusalHolds = new Set<string>()
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  if(b.response_kind==='buyer_venues')return answered({venues:[]})
  if(b.response_kind==='buyer_company_plan')return answered({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return answered({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})}
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);const d=docs.find(x=>x.url===buyer.evidence_url)!
  if(d===rejectedDoc&&rejected++<scenario.attempts){
   const pending=(await scanSpendCalls(db,job,A)).filter(c=>c.status==='reserved')
   assert.equal(pending.length,1,'the serial research turn has a durable hold before it answers')
   refusalHolds.add(pending[0].id)
   return Response.json({error:scenario.error},{status:scenario.status})
  }
  const domain=new URL(d.url).hostname,quote=d.title+' operates an Oakville office for forty staff.'
  return answered({action:'finish',record:{canonical_company:d.title,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:d.url,email:'dana.ruiz@'+domain,email_source_url:d.url,evidence_url:d.url,evidence_quote:quote,signal:quote,why:'Workplace breakfasts.',competitive_relation:'end_buyer',status:'complete'}})
 }
 try{
  const saved:string[]=[]
  const ctx={db,jobId:job,tenantId:A,attempt:1,cap:scanCapConfig({}),accountLimits:null,nativeSearch:true,clock:()=>1797080000}
  const result=await runWithScanSpend(ctx,()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',maxUsd:Infinity,readPage:async url=>{const d=docs.find(x=>x.url===url);return d?{url,title:d.title,text:d.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+d.snippet,page_age:null}:null},onLeadVerified:l=>{saved.push(l.company)}}))
  assert.equal(rejected,scenario.attempts)
  const calls=await scanSpendCalls(db,job,A)
  if(scenario.error==='accounting_uncertain'){
   assert.equal(result.stop,'error')
   assert.equal(result.note,'accounting_uncertain')
   assert.equal(calls.filter(c=>c.status==='kept'&&c.actual_usd===null).length,1)
   assert.equal(calls.filter(c=>c.status==='reserved').length,0)
   return
  }
  if(scenario.error==='completion_unavailable'){
   assert.equal(result.stop,'error')
   assert.deepEqual(result.cut_short,['companies_unchecked'])
  }else{
   assert.equal(result.stop,'end_turn')
  }
  assert.deepEqual(saved,[docs.find(d=>d!==rejectedDoc)!.title])
  assert.equal(refusalHolds.size,1,'retries of a proven local rejection keep the same reservation')
  const rejectedCall=calls.find(c=>refusalHolds.has(c.id))
  assert.deepEqual([rejectedCall?.status,rejectedCall?.actual_usd],['settled',0])
  assert.ok(calls.every(c=>c.status==='settled'&&c.actual_usd===0),'completed answers used the subscription')
 }finally{globalThis.fetch=real;await db.close()}
})
