// The site reader's model in a live search: its questions go through the search's own bounded transport (a named response kind
// each), are paid on the scan's own spend record, stop at their count and at the search's ceiling, and feed the real crawl.
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { migrateAllSqlite } from '../lib/db/sqlite-migrations.ts'
import { sqliteDb } from '../lib/db/client.ts'
process.env.HERMES_GATEWAY_URL='http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.DAZL_HERMES_GATEWAY_TOKEN='fixture-service-token-only'
process.env.DAZL_BUYER_RESEARCH_AGENT='1'
process.env.HERMES_COMPLETION_BACKOFF_MS='1'
const A='c'.repeat(32)
process.env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS=A
const { sitePageModel, SITE_PAGE_QUESTIONS }=await import('../lib/search/hermes-search.ts')
const { runWithScanSpend, scanCapConfig, scanSpendCalls }=await import('../lib/scan/spend-cap.ts')
const { SpendRefused }=await import('../lib/llm/spend-guard.ts')
const { crawlSite }=await import('../lib/connectors/sitecrawl.ts')
const contract={completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true}
async function inScan<T>(reply:(body:{response_kind?:string;prompt:string})=>Response,run:(sent:{response_kind?:string;prompt:string}[])=>Promise<T>){
 const raw=new Database(':memory:');migrateAllSqlite(raw);const db=sqliteDb(raw),job='page-model-'+Math.random().toString(36).slice(2)
 await db.run("INSERT INTO scan_jobs (id,user_id,business_name,industry,location,status,attempts) VALUES (?,?,'Rigging','marine','Harbour','running',1)",[job,A])
 const real=globalThis.fetch,sent:{response_kind?:string;prompt:string}[]=[]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));assert.equal(u.hostname,'hermes.fixture.test','no other host is asked');if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body));sent.push(b);return reply(b)
 }
 try{
  const ctx={db,jobId:job,tenantId:A,attempt:1,cap:scanCapConfig({}),accountLimits:null,nativeSearch:true,clock:()=>1797080000}
  const out=await runWithScanSpend(ctx,()=>run(sent))
  return {out,sent,calls:await scanSpendCalls(db,job,A)}
 }finally{globalThis.fetch=real;await db.close()}
}
const answered=(value:unknown)=>Response.json({text:JSON.stringify(value),model:'claude-sonnet-4-6',usage:{input_tokens:900,output_tokens:40,cache_creation_input_tokens:0,cache_read_input_tokens:0}})

test('each question names its response kind and is settled on the scan; after the count is used up nothing more is sent',async()=>{
 const {out,sent,calls}=await inScan(b=>answered(b.response_kind==='buyer_page_people'?{people:[{name:'Mara Quill',title:'yard foreman'}]}:{links:[2]}),async()=>{
  const ask=sitePageModel(Infinity,2)
  return [await ask('buyer_people_links','LINKS'),await ask('buyer_page_people','TEXT'),await ask('buyer_page_people','TEXT again')]
 })
 assert.deepEqual(out,[{links:[2]},{people:[{name:'Mara Quill',title:'yard foreman'}]},null])
 assert.deepEqual(sent.map(b=>b.response_kind),['buyer_people_links','buyer_page_people'])
 assert.equal(calls.length,2);assert.ok(calls.every(c=>c.status==='settled'&&c.actual_usd!>0),'both are paid for on this scan, none left open')
 assert.ok(SITE_PAGE_QUESTIONS<=12,'a search asks a bounded number of them')
})
test('with nothing left of the search\'s ceiling no question is sent, and none is tried again',async()=>{
 const {sent,calls}=await inScan(()=>answered({people:[]}),async()=>{
  const ask=sitePageModel(0)
  await assert.rejects(ask('buyer_page_people','TEXT'),SpendRefused)
  assert.equal(await ask('buyer_page_people','TEXT'),null)
 })
 assert.deepEqual(sent,[]);assert.equal(calls.length,0)
})
test('the crawl reads a prose team page through it, keeps the printed person, and a refused completion names nobody without failing the crawl',async()=>{
 const doc=(body:string)=>`<html><body>${body}</body></html>`
 const prose='<p>We have looked after working boats on this stretch of the coast for three generations, and the slip, the sheds and the chandlery are open every day that the tide allows.</p>'
 const pages:Record<string,string>={'/robots.txt':'','/':doc(`<h1>Keel &amp; Rope</h1>${prose}<a href="/team">Team</a>`),'/team':doc(`${prose}<p>Since 2019 the yard has been run by Mara Quill, who is the yard foreman and sees every haul-out through herself.</p>`)}
 const get=async(url:string)=>{const body=pages[new URL(url).pathname];return body===undefined?{status:404,body:'',finalUrl:url}:{status:200,body,finalUrl:url}}
 const read=(reply:Parameters<typeof inScan>[0])=>inScan(reply,()=>crawlSite('keelrope-gateway.example',get,0,undefined,false,undefined,undefined,'Yard foreman',20_000,null,sitePageModel(Infinity)))
 const ok=await read(()=>answered({people:[{name:'Mara Quill',title:'yard foreman'},{name:'Odette Marlow',title:'Owner'}]}))
 assert.deepEqual(ok.out.found.filter(f=>f.kind==='person').map(f=>f.value),['Mara Quill, yard foreman'])
 assert.deepEqual(ok.sent.map(b=>b.response_kind),['buyer_page_people']);assert.ok(ok.sent[0].prompt.includes('Mara Quill, who is the yard foreman'))
 const refused=await read(()=>Response.json({error:'invalid_completion'},{status:400}))
 assert.deepEqual(refused.out.found.filter(f=>f.kind==='person'),[]);assert.equal(refused.out.reason,'none_published')
 assert.ok(refused.calls.every(c=>c.status==='settled'),'a refused question leaves no open hold on the scan')
})
