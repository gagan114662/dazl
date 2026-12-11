import test from 'node:test'
import assert from 'node:assert/strict'
import {bothEngines} from './helpers/engines.ts'
import {runWithScanSpend,reserveScanSpend,scanCapConfig,scanSpendCalls,scanSpendRow} from '../lib/scan/spend-cap.ts'
import {SpendRefused} from '../lib/llm/spend-guard.ts'
bothEngines('authorized subscription research has no AI dollar cap but preserves real ledger costs and ordinary tenant limits',async({db})=>{
 const oldSearch=process.env.DAZL_HERMES_SEARCH,oldUsers=process.env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS
 process.env.DAZL_HERMES_SEARCH='1';process.env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS='subscriber'
 try{
  for(const [id,user] of [['sub-job','subscriber'],['ordinary-job','ordinary']])await db.run("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts) VALUES(?,?, 'Fixture','services','Example','running',1)",[id,user])
  const context=(jobId:string,tenantId:string)=>({db,jobId,tenantId,attempt:1,cap:scanCapConfig({}),requestMaxUsd:0.1,nativeSearch:true,accountLimits:{day:0.1,month:0.1}})
  await runWithScanSpend(context('sub-job','subscriber'),async()=>{
   for(let i=0;i<4;i++){const hold=await reserveScanSpend('llm.anthropic',()=>2);assert.ok(hold);await hold.settle(1.5)}
  })
  await db.run("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts) VALUES('product-job','product-customer','Fixture','services','Example','running',1)")
  await assert.rejects(runWithScanSpend(context('product-job','product-customer'),async()=>{for(let i=0;i<4;i++){const hold=await reserveScanSpend('llm.anthropic',()=>2);await hold!.settle(1.5)}}),e=>e instanceof SpendRefused,'a customer search keeps its per-search and per-account caps in agent mode')
  assert.ok(((await scanSpendRow(db,'product-job','product-customer'))?.spend_cap_reserved_usd??0)<=3.3334,'a customer search can never hold more than the per-search cap')
  const calls=await scanSpendCalls(db,'sub-job','subscriber')
  assert.equal(calls.length,4);assert.ok(calls.every(c=>c.status==='settled'&&c.actual_usd===1.5&&c.reserve_usd===2))
  assert.equal((await scanSpendRow(db,'sub-job','subscriber'))?.spend_cap_reserved_usd,6)
  await assert.rejects(runWithScanSpend(context('ordinary-job','ordinary'),()=>reserveScanSpend('llm.anthropic',()=>2)),e=>e instanceof SpendRefused)
  await assert.rejects(runWithScanSpend(context('sub-job','subscriber'),()=>reserveScanSpend('apollo.people',()=>2)),e=>e instanceof SpendRefused,'no new paid enrichment service is uncapped')
 }finally{if(oldSearch===undefined)delete process.env.DAZL_HERMES_SEARCH;else process.env.DAZL_HERMES_SEARCH=oldSearch;if(oldUsers===undefined)delete process.env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS;else process.env.DAZL_SUBSCRIPTION_NO_DAILY_CAP_USERS=oldUsers}
})
