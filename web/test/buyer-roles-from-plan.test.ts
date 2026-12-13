// Order B2: who signs for the purchase is worked out for each search. When the plan names no roles (or could not be made at all), one
// small model call is asked for them; when that fails too the search names no role. A stock list of job titles is never used.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
process.env.HERMES_GATEWAY_URL='http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL='http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN='fixture-service-token-only'
process.env.DAZL_BUYER_RESEARCH_AGENT='1'
process.env.DAZL_HERMES_SEARCH='1'
process.env.HERMES_COMPLETION_BACKOFF_MS='1'
process.env.DAZL_BUYER_FIT_CHECK='0'
const A='b'.repeat(32)
process.env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS=A
const { runHermesDiscovery }=await import('../lib/search/hermes-search.ts')
const { runWithScanSpend, scanCapConfig }=await import('../lib/scan/spend-cap.ts')
const contract={completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true}
const answered=(text:unknown)=>Response.json({text:typeof text==='string'?text:JSON.stringify(text),model:'claude-sonnet-4-6',usage:{input_tokens:100,output_tokens:50,cache_creation_input_tokens:0,cache_read_input_tokens:0}})
const STOCK=/\b(?:owner|operations manager|office manager|purchasing manager|purchasing contact)\b/i
type Plan='refused'|{buyer_contacts:string[]}
type Roles='refused'|'unreadable'|{roles:unknown}
async function search(plan:Plan,roles:Roles){
 const raw=new Database(':memory:');migrateAllSqlite(raw);const db=sqliteDb(raw),job='roles-'+Math.random().toString(36).slice(2)
 await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,'Rigging','marine','Harbour','running',1)",[job,A])
 const real=globalThis.fetch,queries:string[]=[],rolePrompts:string[]=[];let planned:{buyer_contacts:string[]}|null=null
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){queries.push(...b.queries);return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[]])))}
  if(b.response_kind==='buyer_venues')return answered({venues:[]})
  if(b.response_kind==='buyer_company_plan')return plan==='refused'?Response.json({error:'invalid_completion'},{status:400})
   :answered({seller_category:'rope maker',buyer_types:['boat yards'],buyer_contacts:plan.buyer_contacts,location:'Harbour',search_queries:['boat yards Harbour'],buyer_kind:'organisations',request_queries:[],rival_types:[]})
  if(b.response_kind==='buyer_roles'){
   rolePrompts.push(b.prompt)
   return roles==='refused'?Response.json({error:'completion_unavailable'},{status:502}):roles==='unreadable'?answered('I cannot tell.'):answered(roles)
  }
  throw new Error('unexpected model request: '+String(b.response_kind))
 }
 try{
  const ctx={db,jobId:job,tenantId:A,attempt:1,cap:scanCapConfig({}),accountLimits:null,nativeSearch:true,clock:()=>1797080000}
  const result=await runWithScanSpend(ctx,()=>runHermesDiscovery({query:'rope maker Harbour',offer:'Rigging rope for working boats'},{apiKey:'fixture',maxUsd:Infinity,readPage:async()=>null,onPlan:p=>{planned=p}}))
  return {result,queries,rolePrompts,planned:planned as {buyer_contacts:string[]}|null}
 }finally{globalThis.fetch=real;await db.close()}
}
const WITH_ROLE=/\(email OR "staff directory" OR contact\)/

test('a plan that could not be made asks the model once for the roles, and searches with those roles and no stock title',async()=>{
 const r=await search('refused',{roles:['Yard foreman','Harbour master']})
 assert.equal(r.result.stop,'end_turn');assert.equal(r.rolePrompts.length,1)
 assert.ok(r.rolePrompts[0].includes('rope maker Harbour')&&r.rolePrompts[0].includes('Rigging rope for working boats'),'the question carries this search, not a category')
 assert.deepEqual(r.planned?.buyer_contacts,['Yard foreman','Harbour master'])
 assert.ok(r.queries.some(q=>q.includes('Yard foreman')),r.queries.join(' | '))
 assert.ok(!r.queries.some(q=>STOCK.test(q)),'no stock title: '+r.queries.filter(q=>STOCK.test(q)).join(' | '))
})
for(const roles of ['refused','unreadable',{roles:[]},{roles:'Owner'},{roles:[7,'',' ','x'.repeat(81)]}] as Roles[])test(`no plan and no usable roles answer (${JSON.stringify(roles).slice(0,30)}): the search runs with no role at all`,async()=>{
 const r=await search('refused',roles)
 assert.equal(r.result.stop,'end_turn');assert.deepEqual(r.planned?.buyer_contacts,[])
 assert.ok(r.queries.length>0);assert.ok(!r.queries.some(q=>STOCK.test(q)),r.queries.filter(q=>STOCK.test(q)).join(' | '))
 const contact=r.queries.filter(q=>WITH_ROLE.test(q));assert.ok(contact.length>0)
 for(const q of contact)assert.equal(q,'organisations that directly buy the stated offer (email OR "staff directory" OR contact)','the contact search asks without a role')
})
test('a plan that names no roles has them asked once; a plan that names its own is not asked again',async()=>{
 const none=await search({buyer_contacts:[]},{roles:['Bosun','Bosun',' bosun ']})
 assert.equal(none.rolePrompts.length,1);assert.ok(none.rolePrompts[0].includes('boat yards'),'the buyer types the plan found are given');assert.deepEqual(none.planned?.buyer_contacts,['Bosun'])
 assert.ok(none.queries.some(q=>/boat yards Harbour Bosun \(email OR/.test(q)),none.queries.join(' | '))
 const own=await search({buyer_contacts:['Chandler']},'refused')
 assert.equal(own.rolePrompts.length,0);assert.deepEqual(own.planned?.buyer_contacts,['Chandler'])
 assert.ok(own.queries.some(q=>/boat yards Harbour Chandler \(email OR/.test(q)))
})
