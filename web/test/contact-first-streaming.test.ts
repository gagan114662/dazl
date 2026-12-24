import test from 'node:test'
process.env.DAZL_BUYER_RESEARCH_AGENT='0'
import assert from 'node:assert/strict'
import {answerVenuesAside} from './helpers/venues-aside.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

answerVenuesAside()
process.env.HERMES_GATEWAY_URL='http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL='http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN='fixture-service-token-only'
process.env.DAZL_OSM_SOURCES='0'
const {runHermesDiscovery}=await import('../lib/search/hermes-search.ts')
const {runWithoutAccountSpend}=await import('../lib/scan/spend-cap.ts')
const contract={completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1'}
const url='https://buyer.fixture.test/about'
const quote='On December 10, 2026 Buyer Offices opened its Oakville office for forty staff.'
const page={url,title:'Buyer Offices team',page_age:null,text:'Buyer Offices in Oakville. Dana Ruiz, Office Manager. dana.ruiz@buyer.fixture.test. '+quote}
const answer={company:'Buyer Offices',domain:'buyer.fixture.test',person:'Dana Ruiz',title:'Office Manager',person_source_url:url,email:'dana.ruiz@buyer.fixture.test',email_source_url:url,evidence_url:url,evidence_quote:quote,signal:quote,why:quote,signal_date:'2026-12-10'}

test('publishes a checked named contact while later discovery searches and page reads remain blocked',async()=>{
 const realFetch=globalThis.fetch
 let release!:()=>void;const blocked=new Promise<void>(r=>{release=r})
 let published!:()=>void;const publication=new Promise<void>(r=>{published=r})
 let genericSearches=0,finished=false
 const saved:Array<{company:string;email:string|null;proof:string}>=[]
 const evidence=[{url,title:'Buyer Offices team',snippet:page.text},...Array.from({length:6},(_,i)=>({url:`https://other${i}.fixture.test/about`,title:`Other ${i}`,snippet:'Organisation information'}))]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input))
  if(u.pathname==='/health')return Response.json(contract)
  const body=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){
   if(body.queries.some((q:string)=>q.includes('Buyer Offices')))return Response.json({})
   if(++genericSearches>1){await blocked;return Response.json({})}
   return Response.json(Object.fromEntries(body.queries.map((q:string)=>[q,evidence])))
  }
  assert.equal(u.hostname,'hermes.fixture.test','no external network')
  if(body.prompt.startsWith('Plan a customer search'))return Response.json({text:JSON.stringify({seller_category:'wholesale bread supplier',buyer_types:['office teams','schools'],buyer_contacts:['Office Manager','Principal'],location:'Oakville',search_queries:['office teams Oakville','schools Oakville']})})
  if(body.prompt.startsWith('Identify supported BUYERS'))return Response.json({text:JSON.stringify({candidates:[{company:'Buyer Offices',evidence_url:url,signal:quote,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}]})})
  return Response.json({text:JSON.stringify(answer)})
 }
 const pipeline=runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale bread for office breakfasts'},{apiKey:'fixture',readPage:async u=>{if(u===evidence[6].url)await blocked;return u===url?page:null},onLeadVerified:lead=>{if(lead.proof==='confirmed'&&lead.person&&lead.email){saved.push(lead);published()}}})).then(result=>{finished=true;return result})
 try{
  const early=await Promise.race([publication.then(()=>true),new Promise<false>(r=>setTimeout(()=>r(false),350))])
  assert.equal(early,true,'later source work must not hold back the first checked contact')
  assert.equal(finished,false,'the later sources are deliberately still outstanding')
  assert.equal(saved[0]?.email,'dana.ruiz@buyer.fixture.test')
  assert.equal(saved[0]?.proof,'confirmed','snippets and unchecked candidates do not count as streaming leads')
 }finally{release();await pipeline;globalThis.fetch=realFetch}
})

test('already published named work emails are used immediately, but unobserved guesses still require research',async()=>{
 const real=globalThis.fetch
 const primary='Buyer Offices provides property management services in Oakville.'
 const undated='Buyer Offices operates an Oakville office for forty staff.'
 const staff={...page,text:primary+' '+page.text.replace(quote,undated)}
 try{for(const guessed of [false,true]){
  let research=0,researchSearches=0
  globalThis.fetch=async(input,init)=>{
   const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
   const body=JSON.parse(String(init?.body))
   if(u.hostname==='search.fixture.test'){if(body.queries.some((q:string)=>q.includes('Buyer Offices')))researchSearches++;return Response.json(Object.fromEntries(body.queries.map((q:string)=>[q,[{url,title:staff.title,snippet:staff.text}]])))}
   assert.equal(u.hostname,'hermes.fixture.test')
   if(body.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
   if(body.response_kind==='buyer_candidates')return Response.json({text:JSON.stringify({candidates:[{company:'Buyer Offices',evidence_url:url,signal:quote,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}]})})
   research++;return Response.json({text:JSON.stringify({...answer,signal:undated,evidence_quote:undated,why:undated,signal_date:null,email:guessed&&research===1?'dana.guessed@buyer.fixture.test':answer.email})})
  }
  const saved:Array<{email:string|null}>=[]
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale bread'},{apiKey:'fixture',readPage:async u=>u===url||u==='https://buyer.fixture.test/team'?{...staff,url:u}:null,onLeadVerified:l=>{saved.push(l)}}))
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.equal(saved[0]?.email,answer.email,'only the source-published address can be used')
  if(guessed)assert.ok(researchSearches>0,'unpublished guesses do not get a verified-contact fast path')
  else assert.equal(researchSearches,0,'do not search again for an email and employee already on the source page')
 }}finally{globalThis.fetch=real}
})

test('empty sources finish even when they drain during a slow ownership heartbeat',async()=>{
 const real=globalThis.fetch;let pulses=0
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json({})
  return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices','schools'],buyer_contacts:['Manager'],location:'Oakville',search_queries:['office teams Oakville','schools Oakville']})})
 }
 try{
  const pipeline=runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale bread'},{apiKey:'fixture',readPage:async()=>null,onProgress:async()=>{if(++pulses===4)await new Promise(r=>setTimeout(r,40))}}))
  const result=await Promise.race([pipeline,new Promise<null>(r=>setTimeout(()=>r(null),160))])
  assert.ok(result,'completed empty sources must wake the consumer, not leave the search hanging')
  assert.equal(result.stop,'end_turn');assert.deepEqual(result.leads,[])
 }finally{globalThis.fetch=real}
})
