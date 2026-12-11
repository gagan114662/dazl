import test from 'node:test'
import assert from 'node:assert/strict'
process.env.HERMES_GATEWAY_URL='http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL='http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN='fixture-service-token-only'
process.env.DAZL_BUYER_RESEARCH_AGENT='1'
const {runHermesDiscovery}=await import('../lib/search/hermes-search.ts')
const {runWithoutAccountSpend}=await import('../lib/scan/spend-cap.ts')
const contract={completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true}
test('native search researches and incrementally saves more than sixty companies through the agent, without OSM',async()=>{
 const real=globalThis.fetch;const saved:string[]=[];let active=0,peak=0
 const docs=Array.from({length:61},(_,i)=>({url:`https://buyer${i}.fixture.test/team`,title:`Buyer ${i} Offices`,snippet:`Buyer ${i} Offices operates an Oakville office for forty staff.`}))
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  assert.equal(u.hostname,'hermes.fixture.test','no OSM or paid service')
  if(b.response_kind==='buyer_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){
   const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title+(p.url===docs[0].url?', Inc.':''),evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})
  }
  const agent=b.prompt.includes("action:'search'")
  const legacy=docs.find(d=>b.prompt.includes('"company":"'+d.title+'"'))??docs[0]
  const buyer=agent?JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]):{company:legacy.title,evidence_url:legacy.url};const domain=new URL(buyer.evidence_url).hostname
  active++;peak=Math.max(peak,active);await new Promise(r=>setTimeout(r,5));active--
  const official=docs.find(d=>d.url===buyer.evidence_url)!.title
  const record={canonical_company:official,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:buyer.evidence_url,email:'dana.ruiz@'+domain,email_source_url:buyer.evidence_url,evidence_url:buyer.evidence_url,evidence_quote:official+' operates an Oakville office for forty staff.',signal:official+' operates an Oakville office for forty staff.',why:'Workplace breakfast supplies for its forty staff.',competitive_relation:'end_buyer',status:'complete'}
  return Response.json({text:JSON.stringify(agent?{action:'finish',record}:record)})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',readPage:async url=>{const p=docs.find(d=>d.url===url);return p?{url,title:p.title,text:p.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+p.snippet,page_age:null}:null},onLeadVerified:l=>{assert.equal(l.proof,'confirmed');saved.push(l.company)}}))
  assert.equal(r.stop,'end_turn',r.note??'');assert.equal(new Set(saved).size,61,'no fifty-company cap or unpublished end-of-search batch')
  assert.ok(peak>=8,'at least eight independent company research agents must overlap')
 }finally{globalThis.fetch=real}
})
test('agent research keeps the customer per-search dollar ceiling: no model call is sent past it',async()=>{
 const real=globalThis.fetch;let dispatches=0
 globalThis.fetch=async input=>{const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract);if(u.hostname==='hermes.fixture.test')dispatches++;return Response.json({text:'{}'})}
 try{const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Bread'},{apiKey:'fixture',maxUsd:0.000001,readPage:async()=>null}));assert.equal(dispatches,0,'nothing may be sent once the ceiling is reached');assert.equal(r.stop,'error')}finally{globalThis.fetch=real}
})
test('agent research refuses non-subscription authentication before any completion dispatch',async()=>{
 const real=globalThis.fetch;let dispatches=0
 globalThis.fetch=async input=>{if(new URL(String(input)).pathname==='/health')return Response.json({...contract,subscription_auth:false});dispatches++;return Response.json({text:'{}'})}
 try{const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Bread'},{apiKey:'fixture',readPage:async()=>null}));assert.equal(dispatches,0);assert.equal(r.stop,'error');assert.equal(r.note,'subscription_auth_required')}finally{globalThis.fetch=real}
})
