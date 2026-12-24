import test from 'node:test'
process.env.DAZL_BUYER_RESEARCH_AGENT='0'
import assert from 'node:assert/strict'
import { PUBLIC_SECTOR_BUYER_POLICY } from '../lib/discover/public-sector-policy.ts'
import {answerVenuesAside} from './helpers/venues-aside.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

answerVenuesAside()

process.env.HERMES_GATEWAY_URL = 'http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL = 'http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN = 'fixture-service-token-only'
const gatewayContract = { completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1' }
const { runHermesDiscovery } = await import(process.env.DAZL_TEST_HERMES_BASELINE || '../lib/search/hermes-search.ts') as typeof import('../lib/search/hermes-search.ts')
const { runWithoutAccountSpend } = await import('../lib/scan/spend-cap.ts')

const evidence = [
  { title: 'Northstar Offices — Catering', url: 'https://offices.fixture.test/catering', snippet: 'Northstar Offices buys bread and pastries for its office breakfast catering.' },
  { title: 'Harbor Hotel — Suppliers', url: 'https://hotel.fixture.test/suppliers', snippet: 'Harbor Hotel seeks a bread supplier for its guest breakfasts.' },
  { title: 'Neighbour Bakery — Wholesale bread', url: 'https://bakery.fixture.test/wholesale', snippet: 'Neighbour Bakery sells wholesale bread and pastries to local businesses.' },
]

test('seller brief finds supported buyers and excludes a competitor without falling back to seller-name searches', async () => {
  const realFetch = globalThis.fetch
  const searchQueries: string[] = []
  let progressPulses = 0
  let modelCalls = 0
  globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).pathname === '/health') return Response.json(gatewayContract)
    const url = new URL(String(input))
    const body = JSON.parse(String(init?.body))
    if (url.hostname === 'hermes.fixture.test') {
      assert.equal(url.pathname, '/api/hermes/analyze')
      modelCalls++
      if (modelCalls === 1) return Response.json({ text: JSON.stringify({ seller_category: 'wholesale bread supplier', seller_offer: 'bread and pastries', buyer_types: ['office catering teams', 'hotels'], buyer_contacts: ['Catering manager', 'Food purchasing manager'], location: 'Mississauga', search_queries: ['office catering purchasing bread Mississauga', 'hotels seeking bread suppliers Mississauga'] }) })
      return Response.json({ text: JSON.stringify([
        { company: 'Northstar Offices', evidence_url: evidence[0].url, signal: 'Buys bread for breakfast catering', buyer_fit: true, is_competitor: false, competitive_relation:'end_buyer' },
        { company: 'Harbor Hotel', evidence_url: evidence[1].url, signal: 'Seeking a bread supplier', buyer_fit: true, is_competitor: false, competitive_relation:'end_buyer' },
        { company: 'Neighbour Bakery', evidence_url: evidence[2].url, signal: 'Sells wholesale bread', buyer_fit: false, is_competitor: true },
      ]) })
    }
    assert.equal(url.hostname, 'search.fixture.test', 'no external network is permitted')
    assert.equal(url.pathname, '/search')
    searchQueries.push(...body.queries)
    return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, evidence])))
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Mississauga', offer: 'We sell wholesale bread and pastries' }, { readPage:async()=>null, apiKey: 'HERMES_FIXTURE', onProgress:()=>{progressPulses++} }))
    assert.ok(progressPulses >= evidence.length, 'free source reads must renew the live search and queue lease')
    assert.deepEqual(result.leads.map(l => l.company).sort(), ['Harbor Hotel', 'Northstar Offices'], 'a valid buyer survives and the seller peer does not')
    assert.ok(searchQueries.length > 0)
    assert.ok(searchQueries.some(q=>/Catering manager|Food purchasing manager/i.test(q)&&/email|staff directory/i.test(q)), 'initial buyer discovery must target named purchasing contacts, not just dated company announcements')
    assert.ok(searchQueries.every(q => q !== 'bakery Mississauga'), 'planner failure must not silently search the seller category')
    assert.equal(modelCalls, 2, 'planner plus bounded classification; no hidden model-driven search loop')
    assert.ok(result.leads.every(l => l.proof !== 'confirmed'), 'a search snippet is not checked page evidence')
    assert.ok('pages' in result && Array.isArray(result.pages), 'the real scan runner requires a page ledger, not just usage')
    // The plan is two questions asked at once (the company plan and the request sites), then one classification.
    assert.ok('requests' in result && result.requests === 3)
    assert.ok('passes' in result && result.passes === 1)
    assert.ok(result.leads.every(l => ['listed', 'unseen'].includes(l.proof)), 'use the real checked-lead proof contract')
  } finally { globalThis.fetch = realFetch }
})

test('no account spending context means no model or search dispatch', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; return Response.json({ error: 'unavailable' }, { status: 503 }) }
  try {
    const result = await runHermesDiscovery({ query: 'bakery Mississauga' }, { readPage:async()=>null, apiKey: 'HERMES_FIXTURE' })
    assert.equal(calls, 0, 'unfunded calls must be refused before the transport')
    assert.equal(result.stop, 'error')
    assert.match(result.note ?? '', /no_spend_context/)
  } finally { globalThis.fetch = realFetch }
})

test('failed buyer planning never falls back to searching the seller category', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (input) => { if (new URL(String(input)).pathname === '/health') return Response.json(gatewayContract); calls++; return Response.json({ error: 'unavailable' }, { status: 503 }) }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'commercial cleaning Mississauga' }, { readPage:async()=>null, apiKey: 'HERMES_FIXTURE' }))
    assert.equal(calls, 1, 'a planning refusal stops all subsequent model and search calls')
    assert.equal(result.stop, 'error')
    assert.deepEqual(result.leads, [])
  } finally { globalThis.fetch = realFetch }
})

test('an explicit bakery-buyer request for a flour seller keeps an eligible bakery, including the native response envelope', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (input, init) => {
    if (new URL(String(input)).pathname === '/health') return Response.json(gatewayContract)
    const url = new URL(String(input)), body = JSON.parse(String(init?.body))
    if (url.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, evidence])))
    assert.equal(url.hostname, 'hermes.fixture.test')
    calls++
    return Response.json({ response: JSON.stringify(calls === 1
      ? { seller_category: 'flour supplier', buyer_types: ['bakeries'], buyer_contacts: ['Purchasing manager'], location: 'Mississauga', search_queries: ['bakeries purchasing flour in Mississauga'] }
      : [{ company: 'Neighbour Bakery', evidence_url: evidence[2].url, signal: 'Uses flour to make wholesale bread', buyer_fit: true, is_competitor: false, competitive_relation:'end_buyer' }]) })
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'Find bakery buyers in Mississauga', offer: 'We supply flour' }, { readPage:async()=>null, apiKey: 'hermes-search' }))
    assert.deepEqual(result.leads.map(l => l.company), ['Neighbour Bakery'], 'no category blacklist or key-prefix routing')
    assert.equal(result.stop, 'end_turn')
  } finally { globalThis.fetch = realFetch }
})

test('a documented candidate envelope retains supported buyers without trusting arbitrary object values', async () => {
  const realFetch=globalThis.fetch
  let calls=0
  globalThis.fetch=async (input,init)=>{
    const u=new URL(String(input))
    if(u.pathname==='/health') return Response.json(gatewayContract)
    const body=JSON.parse(String(init?.body))
    if(u.hostname==='search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q:string)=>[q,evidence])))
    calls++
    return Response.json({response:JSON.stringify(calls===1?{seller_category:'bread supplier',buyer_types:['hotels'],buyer_contacts:['Manager'],location:'Mississauga',search_queries:['hotel buyers Mississauga']}:{candidates:[{company:'Harbor Hotel',evidence_url:evidence[1].url,signal:'Serves guest breakfasts',buyer_fit:true,is_competitor: false, competitive_relation:'end_buyer'}]})})
  }
  try {
    const result=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Mississauga',offer:'Wholesale bread'},{readPage:async()=>null,apiKey:'fixture'}))
    assert.deepEqual(result.leads.map(x=>x.company),['Harbor Hotel'])
    assert.equal(result.stop,'end_turn')
    assert.equal(calls,2,'normalization never retries a paid call')
  } finally {globalThis.fetch=realFetch}
})

test('unreadable classification retains source URLs but never publishes unclassified competitors as leads', async()=>{
 const real=globalThis.fetch;let calls=0
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,evidence])))
  calls++;return Response.json({response:calls===1?JSON.stringify({seller_category:'bread supplier',buyer_types:['hotels'],buyer_contacts:['Manager'],location:'Oakville',search_queries:['hotel buyers Oakville']}):'unreadable model output'})
 }
 try {
  const got=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale bread'},{readPage:async()=>null,apiKey:'fixture'}))
  assert.equal(got.stop,'end_turn');assert.equal(got.leads.length,0,'unclassified supplier titles must not become buyer-company records')
  assert.equal(calls,2,'no paid model retry or seller-category fallback');assert.equal(got.pages.length,3,'independent search evidence remains in the source ledger')
 } finally {globalThis.fetch=real}
})


test('one full query cannot starve independent buyer categories of evidence',async()=>{
 const real=globalThis.fetch;let calls=0
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,q.includes('hotels')?[evidence[1]]:Array.from({length:12},(_,i)=>({title:'Office index '+i,url:'https://index.fixture.test/'+i,snippet:'Office index'}))])))
  calls++;return Response.json({response:JSON.stringify(calls===1?{seller_category:'bread supplier',buyer_types:['offices','hotels'],buyer_contacts:['Manager'],location:'Oakville',search_queries:['offices','venues']}:b.prompt.includes(evidence[1].url)?{candidates:[{company:'Harbor Hotel',evidence_url:evidence[1].url,signal:'Seeking bread supplier',buyer_fit:true,is_competitor: false, competitive_relation:'end_buyer'}]}:{candidates:[]})})
 }
 try {
  const got=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale bread'},{readPage:async()=>null,apiKey:'fixture'}))
  assert.ok(got.pages.includes(evidence[1].url),'second buyer category must survive the shared evidence ceiling')
  assert.equal(got.leads[0]?.company,'Harbor Hotel')
 } finally {globalThis.fetch=real}
})


test('a single complete json tag wrapper is formatting, not a failed buyer analysis',async()=>{
 const real=globalThis.fetch;let n=0
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[evidence[1]]])))
  n++;return Response.json({response:n===1?JSON.stringify({seller_category:'bread supplier',buyer_types:['hotels'],buyer_contacts:['Manager'],location:'Oakville',search_queries:['hotel buyers Oakville']}):'<json>'+JSON.stringify({candidates:[{company:'Harbor Hotel',evidence_url:evidence[1].url,signal:'Seeking bread supplier',buyer_fit:true,is_competitor: false, competitive_relation:'end_buyer'}]})+'</json>'})
 }
 try{
  const got=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Bread'},{apiKey:'fixture',readPage:async()=>null}))
  assert.equal(got.leads[0]?.company,'Harbor Hotel');assert.notEqual(got.leads[0]?.confidence,'low')
 }finally{globalThis.fetch=real}
})


test('resolved country context reaches buyer queries instead of inventing a different same-named city',async()=>{
 const real=globalThis.fetch;let n=0;const searched:string[]=[]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){searched.push(...b.queries);return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[evidence[1]]])))}
  n++;return Response.json({response:JSON.stringify(n===1?{seller_category:'IT support',buyer_types:['hotels'],buyer_contacts:['Manager'],location:'Hamilton',search_queries:['Hamilton hotels']}:{candidates:[]})})
 }
 try{
  const got=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'managed IT Hamilton',offer:'IT support',market:{country:'CA',language:'en'}},{apiKey:'fixture',readPage:async()=>null}))
  assert.equal(got.stop,'end_turn');assert.ok(searched.length>0);assert.ok(searched.every(q=>q.includes('Canada')),'resolved country must qualify every buyer query')
 }finally{globalThis.fetch=real}
})


test('supplier-heavy model queries cannot replace independent buyer-category discovery',async()=>{
 const real=globalThis.fetch;const searched:string[]=[]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){searched.push(...b.queries);return Response.json({})}
  return Response.json({response:JSON.stringify({seller_category:'IT support',buyer_types:['accounting firms','clinics'],buyer_contacts:['Manager'],location:'Hamilton',search_queries:['Hamilton IT support providers']})})
 }
 try{
  await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'managed IT Hamilton',offer:'IT support',market:{country:'CA'}},{apiKey:'fixture',readPage:async()=>null}))
  assert.ok(searched.some(q=>q.includes('accounting firms')&&!q.includes('IT support')))
  assert.ok(searched.some(q=>q.includes('clinics')&&!q.includes('IT support')))
  assert.ok(searched.every(q=>!q.includes('IT support providers')),'supplier-query drift must not be sent to a buyer search')
 }finally{globalThis.fetch=real}
})


test('every paid buyer stage requests its bounded structured response kind',async()=>{
 const real=globalThis.fetch;const kinds:unknown[]=[]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json({...gatewayContract,structured_outputs:true,schema_max_bytes:4096})
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[evidence[1]]])))
  kinds.push(b.response_kind)
  return Response.json({response:JSON.stringify(kinds.length===1?{seller_category:'bread supplier',buyer_types:['hotels'],buyer_contacts:['Manager'],location:'Oakville',search_queries:['hotel buyers Oakville']}:{candidates:[{company:'Harbor Hotel',evidence_url:evidence[1].url,signal:'Serves guest breakfasts',buyer_fit:true,is_competitor: false, competitive_relation:'end_buyer'}]})})
 }
 try{
  const got=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Bread'},{apiKey:'fixture',readPage:async()=>null}))
  assert.deepEqual(kinds,['buyer_company_plan','buyer_candidates'])
  assert.equal(got.leads[0]?.company,'Harbor Hotel')
 }finally{globalThis.fetch=real}
})


test('readable directory body can ground a buyer identity missing from its index snippet',async()=>{
 const real=globalThis.fetch;let n=0
 const directory={title:'Oakville business directory',url:'https://directory.fixture.test/hotels',snippet:'Local organisations'}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[directory]])))
  n++;return Response.json({response:JSON.stringify(n===1?{seller_category:'bread supplier',buyer_types:['hotels'],buyer_contacts:['Manager'],location:'Oakville',search_queries:['Oakville hotels']}:n===2?{candidates:[{company:'Harbor Hotel',evidence_url:directory.url,signal:'Serves hotel breakfasts',buyer_fit:true,is_competitor: false, competitive_relation:'end_buyer'}]}:{domain:null,person:null,signal:null,signal_date:null})})
 }
 try{
  const got=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Bread'},{apiKey:'fixture',readPage:async url=>url===directory.url?{url,title:directory.title,text:'Harbor Hotel operates a hotel in Oakville and serves guest breakfasts.',page_age:null}:null}))
  assert.equal(got.leads[0]?.company,'Harbor Hotel','actual directory text must reach both classification and identity grounding')
  assert.ok(got.leads.every(l=>!l.date_on_page),'reading a directory never manufactures dated intent')
 }finally{globalThis.fetch=real}
})


test('a synchronous source reader failure does not discard an independently readable buyer page',async()=>{
 const real=globalThis.fetch;let n=0
 const directory={title:'Oakville business directory',url:'https://directory.fixture.test/hotels',snippet:'Local organisations'}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[evidence[2],directory]])))
  n++;return Response.json({response:JSON.stringify(n===1?{seller_category:'bread supplier',buyer_types:['hotels'],buyer_contacts:['Manager'],location:'Oakville',search_queries:['Oakville hotels']}:n===2?{candidates:[{company:'Harbor Hotel',evidence_url:directory.url,signal:'Serves hotel breakfasts',buyer_fit:true,is_competitor: false, competitive_relation:'end_buyer'}]}:{domain:null,person:null,signal:null,signal_date:null})})
 }
 try{
  const got=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Bread'},{apiKey:'fixture',readPage:url=>{if(url===evidence[2].url)throw new Error('one_source_failed');return Promise.resolve(url===directory.url?{url,title:directory.title,text:'Harbor Hotel operates a hotel in Oakville and serves guest breakfasts.',page_age:null}:null)}}))
  assert.equal(got.stop,'end_turn');assert.equal(got.leads[0]?.company,'Harbor Hotel')
 }finally{globalThis.fetch=real}
})


test('broad buyer discovery covers late segments and classifies more than six candidates in bounded source batches',async()=>{
 const real=globalThis.fetch;const qs:string[]=[];let classifications=0
 const types=['office teams with 20+ staff','event organisers','venues','schools','brokerages','businesses moving premises','businesses hiring','businesses celebrating milestones']
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){
   qs.push(...b.queries)
   return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,Array.from({length:3},(_,rank)=>{const n=types.findIndex(v=>q.startsWith(v));const id=Math.max(n,0)*3+rank;return {title:'Example Buyer '+id,url:'https://buyer'+id+'.fixture.test/news',snippet:'Example Buyer '+id+' operates a corporate event space with staff catering needs.'}})])))
  }
  if(b.response_kind==='buyer_company_plan')return Response.json({response:JSON.stringify({seller_category:'wholesale food supplier',buyer_types:types,buyer_contacts:['Office manager','Events manager'],location:'Oakville',search_queries:['Oakville businesses opening new offices']})})
  assert.equal(b.response_kind,'buyer_candidates');classifications++
  const docs=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);assert.ok(docs.length<=12,'one classifier never receives an unbounded evidence payload')
  return Response.json({response:JSON.stringify({candidates:docs.slice(0,6).map((r:{title:string,url:string},i:number)=>({company:r.title,evidence_url:r.url,signal:'Operates corporate event space',buyer_fit:i!==5,is_competitor:i===5,competitive_relation:i===5?'same_category':'end_buyer'}))})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale food for all the requested buyer segments'},{readPage:async()=>null,apiKey:'fixture'}))
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.ok(qs.some(q=>q.startsWith(types[7])),'later buyer segments cannot be silently cut off')
  assert.ok(classifications>=2,'a single six-candidate response cannot be the whole buyer search')
  assert.ok(r.leads.length>=10,'several supported buyer cohorts must survive discovery, without being called READY')
  assert.equal(new Set(r.leads.map(l=>l.company)).size,r.leads.length)
  assert.ok(r.leads.every(l=>l.proof!=='confirmed'),'wider discovery does not fake source verification')
 }finally{globalThis.fetch=real}
})

test('one settled malformed classification batch cannot erase independently classified buyers from another batch',async()=>{
 const real=globalThis.fetch;let classifications=0;const classifiedUrls:string[]=[]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,Array.from({length:24},(_,i)=>({title:'Example Organisation '+i,url:'https://org'+i+'.fixture.test/news',snippet:'Example Organisation '+i+' operates an office with staff catering needs.'}))])))
  if(b.response_kind==='buyer_company_plan')return Response.json({response:JSON.stringify({seller_category:'food supplier',buyer_types:['offices'],buyer_contacts:['Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  classifications++;const docs=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);classifiedUrls.push(...docs.map((d:{url:string})=>d.url))
  return Response.json({response:classifications===1?JSON.stringify({candidates:[{company:docs[0].title,evidence_url:docs[0].url,signal:'Operates an office',buyer_fit:true,is_competitor: false, competitive_relation:'end_buyer'}]}):'settled unreadable response'})
 }
 try{const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale food'},{readPage:async()=>null,apiKey:'fixture'}));assert.equal(r.stop,'end_turn');assert.equal(r.leads.length,1);assert.ok(classifications>=2);assert.equal(classifiedUrls.length,24,'all evidence is classified');assert.equal(new Set(classifiedUrls).size,24,'no paid retries of a settled malformed batch')}finally{globalThis.fetch=real}
})

test('same-category and close-substitute sellers cannot pass on contradictory buyer flags in any industry',async()=>{
 const real=globalThis.fetch
 for(const [query,offer] of [['bakery Oakville','Wholesale bread and pastries'],['commercial cleaning Milton','Office cleaning services'],['recruitment agency Toronto','Recruitment services']]){
  const docs=[['Example Peer','same_category'],['Example Substitute','close_substitute'],['Example Customer','end_buyer'],['Example Unclear','unknown']].map(([title,relation],i)=>({title,url:'https://scope'+i+'.fixture.test/',snippet:title+' operates a documented business',relation}))
  globalThis.fetch=async(input,init)=>{
   const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
   const b=JSON.parse(String(init?.body))
   if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
   if(b.response_kind==='buyer_company_plan')return Response.json({response:JSON.stringify({seller_category:offer,buyer_types:['offices'],buyer_contacts:['Manager'],location:'Ontario',search_queries:['office customers Ontario']})})
   return Response.json({response:JSON.stringify({candidates:docs.map(d=>({company:d.title,evidence_url:d.url,signal:'Operates documented business',buyer_fit:true,is_competitor:false,competitive_relation:d.relation}))})})
  }
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query,offer},{readPage:async()=>null,apiKey:'fixture'}))
  assert.deepEqual(r.leads.map(l=>l.company),['Example Customer'],'both close substitutes and unknown competitive roles must fail closed for '+query)
 }
 globalThis.fetch=real
})

test('specific dated-event queries survive planning instead of being replaced by evergreen category searches',async()=>{
 const real=globalThis.fetch;const dispatched:string[]=[]
 const eventQuery='Oakville companies announcing new headquarters opening 2026'
 const fresh={title:'Example Growth Company',url:'https://growth.fixture.test/opening',snippet:'Example Growth Company announced a new Oakville headquarters opening.'}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){dispatched.push(...b.queries);return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,q===eventQuery?[fresh]:[evidence[0]]])))}
  if(b.response_kind==='buyer_company_plan')return Response.json({response:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices with 20+ staff'],buyer_contacts:['Office manager'],location:'Oakville',search_queries:[eventQuery]})})
  return Response.json({response:JSON.stringify({candidates:b.prompt.includes(fresh.url)?[{company:fresh.title,evidence_url:fresh.url,signal:'Announced an Oakville headquarters opening',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}]:[]})})
 }
 try{const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Bread for offices with 20+ staff'},{readPage:async()=>null,apiKey:'fixture'}));assert.match(dispatched[0],/Office manager.*email/,'named buyers get retrieval priority');assert.ok(dispatched.includes(eventQuery),'the exact dated-event query is retained for optional HOT evidence');assert.ok(r.pages.includes(fresh.url));assert.equal(r.leads[0]?.company,fresh.title);assert.notEqual(r.leads[0]?.proof,'confirmed','an event-query result is not checked event-date proof')}finally{globalThis.fetch=real}
})


test('candidate selection sees an actual dated buying request beyond website navigation',async()=>{
 const real=globalThis.fetch
 const quote='Rivergate Offices invites cleaning proposals for its Toronto building on December 4, 2026.'
 const news={title:'Rivergate Offices procurement notice',url:'https://rivergate.fixture.test/news/cleaning',snippet:'Rivergate Offices company announcements'}
 const team={url:'https://rivergate.fixture.test/team',title:'Rivergate Offices team',page_age:null,text:'Rivergate Offices. Morgan Reed, Facilities Manager. morgan@rivergate.fixture.test'}
 let candidatePrompt=''
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(gatewayContract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[news]])))
  assert.equal(u.hostname,'hermes.fixture.test','no real provider calls')
  let response:unknown
  if(b.response_kind==='buyer_company_plan')response={seller_category:'commercial cleaning',buyer_types:['office buildings'],buyer_contacts:['Facilities Manager'],location:'Toronto',search_queries:['Toronto offices cleaning proposals December 2026']}
  else if(b.response_kind==='buyer_candidates'){
   candidatePrompt=b.prompt
   response={candidates:b.prompt.includes(quote)?[{company:'Rivergate Offices',evidence_url:news.url,signal:quote,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}]:[]}
  }else response={domain:'rivergate.fixture.test',signal:quote,signal_date:'2026-12-04',evidence_url:news.url,evidence_quote:quote,person:'Morgan Reed',title:'Facilities Manager',person_source_url:team.url,email:'morgan@rivergate.fixture.test',email_source_url:team.url,linkedin_url:null}
  return Response.json({response:JSON.stringify(response)})
 }
 try {
  const result=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'commercial cleaning Toronto',offer:'Office cleaning services'},{apiKey:'fixture',readPage:async url=>url===news.url?{...news,page_age:null,text:'Navigation menu '.repeat(450)+quote+' Ordinary page copy '.repeat(200)}:url===team.url?team:null}))
  assert.ok(candidatePrompt.includes(quote),'the classifier must receive the literal buying request from the page, not just navigation')
  assert.equal(result.leads.length,1);assert.equal(result.leads[0].date_on_page,true,JSON.stringify(result.leads[0]))
  assert.equal(result.leads[0].email,'morgan@rivergate.fixture.test')
 }finally{globalThis.fetch=real}
})
test('an occasion named in the brief (companies hiring, moving, opening) means the organisations living it, never the firms that sell services for it',async()=>{
 const real=globalThis.fetch;const prompts:Record<string,string>={}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json({...gatewayContract,structured_outputs:true,schema_max_bytes:4096})
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[evidence[1]]])))
  prompts[b.response_kind]??=b.prompt
  return Response.json({response:JSON.stringify(b.response_kind==='buyer_company_plan'?{seller_category:'bread supplier',buyer_types:['hotels'],buyer_contacts:['Manager'],location:'Oakville',search_queries:['hotel buyers Oakville']}:{candidates:[{company:'Harbor Hotel',evidence_url:evidence[1].url,signal:'Serves guest breakfasts',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}]})})
 }
 try{
  await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Bread for offices and companies hiring, moving or celebrating'},{apiKey:'fixture',readPage:async()=>null}))
  for(const kind of ['buyer_company_plan','buyer_candidates']){
   assert.match(prompts[kind],/the organisations going through that occasion/,kind)
   assert.match(prompts[kind],/never the businesses that sell services for it/,kind)
   assert.match(prompts[kind],/Apply this to any occasion and any industry/,kind+': a general rule, not a list of trades')
  }
  for(const k of ['buyer_company_plan','buyer_candidates'])assert.match(prompts[k],/such a firm is not a buyer in this search/)
  const companyQuestion = prompts['buyer_candidates'].split('\nEVIDENCE:', 1)[0]
  assert.equal(companyQuestion.split(PUBLIC_SECTOR_BUYER_POLICY).length, 2, '#1792: send the public-sector rule once to the company classifier')
  assert.match(prompts['buyer_candidates'],/the place is taken as typed/);assert.match(prompts['buyer_candidates'],/the whole organisation, not its local branch/)
  assert.match(prompts['buyer_company_plan'],/Who benefits is not who buys/);assert.match(prompts['buyer_company_plan'],/serves people one at a time/)
  // The buyer is whoever chooses and pays: a tenant is not the buyer of services to the landlord's property, and stated limits count.
  {const kind='buyer_candidates'
   assert.match(prompts[kind],/the party that itself chooses and pays for this offer/)
   assert.match(prompts[kind],/a guess that it \\"would need\\" the offer is not evidence|a guess that it "would need" the offer is not evidence/)
   assert.match(prompts[kind],/When the OFFER states limits/)
  }
 }finally{globalThis.fetch=real}
})

test('the candidate question rules out the seller\'s own trade bodies and a whole government named as such, for any trade', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../lib/search/hermes-search.ts', import.meta.url), 'utf8')
  assert.match(src, /membership organisation whose members are businesses in the SELLER's own trade is not a buyer/)
  assert.match(src, /competitive_relation is same_category for it/)
  assert.match(src, /A whole level of government named as such[^.]*is not one organisation anyone can approach: entity is other for it/)
  assert.match(src, /a named ministry, agency, municipality, board or facility is an organisation like any other/)
})

test('the candidate question asks for the organisation behind a described building or project, never the description as a name', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../lib/search/hermes-search.ts', import.meta.url), 'utf8')
  assert.match(src, /A description of a building, a project or a kind of premises[^.]*is not an organisation's name/)
  assert.match(src, /give that organisation under its own name; when it does not, entity is other/)
})
