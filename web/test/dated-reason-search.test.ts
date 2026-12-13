// The whole search with its free sources and its model faked: a company that is kept is saved with its contact first, and then
// again with the dated item its own website shows. The day comes from the page that was read, never from the model's answer.
// The fit-and-area question is one more request per company and is tested on its own (test/p1-fit-precheck.test.ts).
process.env.DAZL_BUYER_FIT_CHECK='0'
import test from 'node:test'
import assert from 'node:assert/strict'
import {answerVenuesAside} from './helpers/venues-aside.ts'
import type {CheckedLead} from '../lib/discover/check.ts'
answerVenuesAside()
process.env.HERMES_GATEWAY_URL='http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL='http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN='fixture-service-token-only'
process.env.DAZL_BUYER_RESEARCH_AGENT='1'
const {runHermesDiscovery}=await import('../lib/search/hermes-search.ts')
const {runWithoutAccountSpend}=await import('../lib/scan/spend-cap.ts')
const contract={completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true}
const day=(ago:number)=>new Date(Date.now()-ago*86_400_000).toISOString().slice(0,10)
const TEAM='https://buyer.fixture.test/team',ITEM='https://buyer.fixture.test/news/a-new-floor-opens/'
const proof='Buyer Offices operates an Oakville office for forty staff.',itemQuote='Buyer Offices has opened a new floor for its growing support team.'
const NULLS={canonical_company:null,domain:null,person:null,title:null,person_source_url:null,email:null,email_source_url:null,linkedin_url:null,evidence_url:null,evidence_quote:null,signal:null,signal_date:null,why:null,primary_business_quote:null,primary_business_source_url:null,competitive_relation:null,status:null,located_in:null,area:null}

// reason: what the model answers on a turn of the reason task; nothing (or no script) is the finish below.
async function search(reason?:(prompt:string,turn:number)=>unknown){
 const real=globalThis.fetch,saved:CheckedLead[]=[],reasonPrompts:string[]=[],searchBodies:Record<string,unknown>[]=[]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  // a service that takes max_age_days answers such a request with recent pages and the day it knows for each
  if(u.hostname==='search.fixture.test'){searchBodies.push(b);return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,'max_age_days' in b?[{url:ITEM,title:'A new floor opens',snippet:itemQuote,date:day(12)}]:[{url:TEAM,title:'Buyer Offices',snippet:proof}]])))}
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:proof,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  assert.equal(b.response_kind,'buyer_research_turn','the reason is asked in the research turn\'s own answer format')
  if(b.prompt.includes('One task now')){
   reasonPrompts.push(b.prompt)
   const scripted=reason?.(b.prompt,reasonPrompts.length)
   if(scripted)return Response.json({text:JSON.stringify(scripted)})
   // the model names a day the page does not carry
   return Response.json({text:JSON.stringify({action:'finish',queries:null,url:null,domain:null,record:{...NULLS,signal:'Opened a new floor for its support team.',evidence_quote:itemQuote,evidence_url:ITEM,signal_date:day(3)}})})
  }
  return Response.json({text:JSON.stringify({action:'finish',queries:null,url:null,domain:null,record:{...NULLS,domain:'buyer.fixture.test',person:'Dana Ruiz',title:'Office Manager',person_source_url:TEAM,email:'dana.ruiz@buyer.fixture.test',email_source_url:TEAM,evidence_url:TEAM,evidence_quote:proof,signal:proof,why:'Breakfast for its forty staff.',competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',
   readPage:async url=>url===TEAM?{url,title:'Buyer Offices team',page_age:null,text:'Buyer Offices. Dana Ruiz, Office Manager. dana.ruiz@buyer.fixture.test. '+proof,navigation_links:['https://buyer.fixture.test/news/']}
    :url===ITEM?{url,title:'A new floor opens | Buyer Offices',page_age:null,text:'A new floor opens '+itemQuote,published:day(12),structured:[JSON.stringify({'@type':'BlogPosting',headline:'A new floor opens',datePublished:day(12)+'T08:00:00Z',mainEntityOfPage:{'@id':ITEM}})]}:null,
   onLeadVerified:l=>{if(l.proof==='confirmed')saved.push(l)}}))
  return {r,saved,reasonPrompts,searchBodies}
 }finally{globalThis.fetch=real}
}

test('a search saves a kept company with its contact, then with the dated reason its own page establishes',async()=>{
 delete process.env.DAZL_DATED_REASON
 const {r,saved,reasonPrompts,searchBodies}=await search()
 assert.equal(r.stop,'end_turn',r.note??'')
 assert.equal(reasonPrompts.length,1)
 assert.deepEqual(saved.map(l=>[l.company,l.email,l.dated_reason?.date??null]),[['Buyer Offices','dana.ruiz@buyer.fixture.test',null],['Buyer Offices','dana.ruiz@buyer.fixture.test',day(12)]])
 const lead=r.leads.find(l=>l.company==='Buyer Offices')!
 assert.deepEqual(lead.dated_reason,{text:'Opened a new floor for its support team.',quote:itemQuote,source_url:ITEM,date:day(12),proof:'page_structured',note:'the page\'s own typed BlogPosting.datePublished states the day'})
 assert.equal(lead.evidence_url,TEAM,'the page the company was found on stays the lead\'s own')
 assert.ok(searchBodies.every(b=>!('max_age_days' in b)),'the search service is asked as before unless it is said to take a time limit')
})

test('DAZL_DATED_REASON=0 turns the task off: one save, no extra model request',async()=>{
 process.env.DAZL_DATED_REASON='0'
 try{
  const {r,saved,reasonPrompts}=await search()
  assert.deepEqual([reasonPrompts.length,saved.length,r.leads.find(l=>l.company==='Buyer Offices')?.dated_reason],[0,1,undefined])
 }finally{delete process.env.DAZL_DATED_REASON}
})

test('a search service said to take a time limit (DAZL_SEARCH_MAX_AGE=1) is asked for recent results for the reason only; a result\'s date reaches the research as a hint',async()=>{
 delete process.env.DAZL_DATED_REASON
 process.env.DAZL_SEARCH_MAX_AGE='1'
 try{
  const {r,reasonPrompts,searchBodies}=await search((_,turn)=>turn===1?{action:'search',queries:['"Buyer Offices" news'],url:null,domain:null,record:null}:null)
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.deepEqual(searchBodies.filter(b=>'max_age_days' in b),[{queries:['"Buyer Offices" news'],max_age_days:90}])
  assert.ok(searchBodies.some(b=>!('max_age_days' in b)),'the search for companies carries no time limit')
  assert.ok(reasonPrompts[1].includes(`"result_date":"${day(12)}"`),'the day the service gives for a result is shown beside it')
  // the stored day is still the one the page itself establishes
  assert.deepEqual([r.leads.find(l=>l.company==='Buyer Offices')?.dated_reason?.date,r.leads.find(l=>l.company==='Buyer Offices')?.dated_reason?.proof],[day(12),'page_structured'])
 }finally{delete process.env.DAZL_SEARCH_MAX_AGE}
})

test('without that setting the reason\'s search is the plain one: no time limit is sent',async()=>{
 delete process.env.DAZL_DATED_REASON;delete process.env.DAZL_SEARCH_MAX_AGE
 const {searchBodies,reasonPrompts}=await search((_,turn)=>turn===1?{action:'search',queries:['"Buyer Offices" news'],url:null,domain:null,record:null}:null)
 assert.equal(reasonPrompts.length,2)
 assert.ok(searchBodies.length>0&&searchBodies.every(b=>!('max_age_days' in b)))
 assert.ok(!reasonPrompts[1].includes('result_date'))
})
