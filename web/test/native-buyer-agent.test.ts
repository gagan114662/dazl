// These tests count and script the model requests of the search itself. The fit-and-area question asked before each company's
// research (test/p1-fit-precheck.test.ts) is one more request per company, so it is switched off here and tested on its own.
process.env.DAZL_BUYER_FIT_CHECK='0'
import test from 'node:test'
import assert from 'node:assert/strict'
import {answerVenuesAside} from './helpers/venues-aside.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

answerVenuesAside()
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
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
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
  assert.ok(peak>=2&&peak<=3,'two to three companies are researched at once, never more (free search sources throttle): '+peak)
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
test('the same search asked by several company agents reaches the search service once per run',async()=>{
 const real=globalThis.fetch;const asked:string[]=[];const shared='Oakville business directory office managers'
 const docs=Array.from({length:6},(_,i)=>({url:`https://buyer${i}.fixture.test/team`,title:`Buyer ${i} Offices`,snippet:`Buyer ${i} Offices operates an Oakville office for forty staff.`}))
 const turn=new Map<string,number>()
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){asked.push(...b.queries);return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))}
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);const domain=new URL(buyer.evidence_url).hostname
  const n=(turn.get(domain)??0)+1;turn.set(domain,n)
  if(n===1)return Response.json({text:JSON.stringify({action:'search',queries:[shared,'  '+shared.toUpperCase()+' ']})})
  const official=docs.find(d=>d.url===buyer.evidence_url)!.title,q=official+' operates an Oakville office for forty staff.'
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:official,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:buyer.evidence_url,email:'dana.ruiz@'+domain,email_source_url:buyer.evidence_url,evidence_url:buyer.evidence_url,evidence_quote:q,signal:q,why:'Workplace breakfast supplies.',competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const saved:string[]=[]
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',readPage:async url=>{const p=docs.find(d=>d.url===url);return p?{url,title:p.title,text:p.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+p.snippet,page_age:null}:null},onLeadVerified:l=>{saved.push(l.company)}}))
  assert.equal(r.stop,'end_turn',r.note??'');assert.equal(new Set(saved).size,6)
  assert.equal(asked.filter(q=>q.trim().toLowerCase()===shared.toLowerCase()).length,1,'six agents asking the same thing cost one search, not twelve')
 }finally{globalThis.fetch=real}
})
test('a search batch the search service did not answer is reported with its size, and the run keeps the pages that did arrive',async()=>{
 const real=globalThis.fetch,realWarn=console.warn;const asked:string[]=[];let searches=0,refused='';process.env.HERMES_SEARCH_BACKOFF_MS='5';const warned:Record<string,unknown>[]=[];console.warn=(line:unknown)=>{try{warned.push(JSON.parse(String(line)))}catch{}};const shared='Oakville business directory office managers'
 const docs=Array.from({length:6},(_,i)=>({url:`https://buyer${i}.fixture.test/team`,title:`Buyer ${i} Offices`,snippet:`Buyer ${i} Offices operates an Oakville office for forty staff.`}))
 const turn=new Map<string,number>()
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){asked.push(...b.queries);const key=b.queries.join('|');if(++searches===2)refused=key;if(key===refused)return Response.json({error:'search_sources_unavailable'},{status:503});return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))}
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);const domain=new URL(buyer.evidence_url).hostname
  const n=(turn.get(domain)??0)+1;turn.set(domain,n)
  if(n===1)return Response.json({text:JSON.stringify({action:'search',queries:[shared,'  '+shared.toUpperCase()+' ']})})
  const official=docs.find(d=>d.url===buyer.evidence_url)!.title,q=official+' operates an Oakville office for forty staff.'
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:official,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:buyer.evidence_url,email:'dana.ruiz@'+domain,email_source_url:buyer.evidence_url,evidence_url:buyer.evidence_url,evidence_quote:q,signal:q,why:'Workplace breakfast supplies.',competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const saved:string[]=[]
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',readPage:async url=>{const p=docs.find(d=>d.url===url);return p?{url,title:p.title,text:p.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+p.snippet,page_age:null}:null},onLeadVerified:l=>{saved.push(l.company)}}))
  assert.equal(r.stop,'end_turn',r.note??'');assert.equal(new Set(saved).size,6)
  const dropped=warned.filter(w=>w.type==='buyer_search_batch_dropped')
  assert.equal(dropped.length,1,'the unanswered batch is said, not silently lost');assert.equal(dropped[0].status,503);assert.ok(Number(dropped[0].queries)>=1)
 }finally{globalThis.fetch=real;console.warn=realWarn;delete process.env.HERMES_SEARCH_BACKOFF_MS}
})
test('when the buyers are people, public request boards are searched first and each request is saved as a lead; organisation research is not run',async()=>{
 const real=globalThis.fetch;const kinds:string[]=[],searched:string[]=[];const saved:Array<{company:string;reply?:string;reason?:string}>=[]
 const board='https://board.fixture.test/jobs/housekeepers/oakville',quote='We are a family of four looking for someone to clean our house every two weeks.'
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){searched.push(...b.queries);return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[{url:board,title:'Housekeeping jobs in Oakville',snippet:'Families looking for housekeepers.'}]])))}
  kinds.push(b.response_kind)
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'house cleaning',buyer_types:[],buyer_contacts:[],location:'Oakville',search_queries:[],buyer_kind:'individuals',request_queries:['looking for house cleaner Oakville','housekeeper wanted Oakville']})})
  if(b.response_kind==='buyer_requests')return Response.json({text:JSON.stringify({posts:[{poster:'Carolina B.',quote,post_url:null,date_printed:'December 3, 2026',role:'person_requesting',reply_contact:null},{poster:'Sparkle Pros',quote:'We offer residential cleaning across Oakville.',post_url:null,date_printed:null,role:'seller_advertising',reply_contact:null}]})})
  throw new Error('unexpected model call '+b.response_kind)
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'house cleaner Oakville',offer:'House cleaning for homes'},{apiKey:'fixture',readPage:async url=>url===board?{url,title:'Housekeeping jobs in Oakville',page_age:null,text:'Carolina B. Posted December 3, 2026\n'+quote+'\nSparkle Pros\nWe offer residential cleaning across Oakville.'}:null,onLeadVerified:l=>{saved.push({company:l.company,reply:l.request_reply,reason:l.contact_research?.reason})}}))
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.deepEqual(searched.sort(),['housekeeper wanted Oakville','looking for house cleaner Oakville'],'only the request searches run')
  assert.deepEqual(kinds,['buyer_company_plan','buyer_requests'])
  assert.equal(saved.length,1);assert.match(saved[0].company,/Carolina B\./);assert.match(saved[0].reply??'',/reply through the post on board\.fixture\.test/i);assert.equal(saved[0].reason,'public_request_post')
  assert.equal(r.leads.length,1)
 }finally{globalThis.fetch=real}
})
test('every search first asks where these buyers post, then reads those places alongside the normal company search',async()=>{
 const real=globalThis.fetch;const kinds:string[]=[];const saved:string[]=[];const searched:string[]=[];let venuePrompt=''
 const tender='https://tenders.fixture.test/open/oakville',quote='The school board invites quotations for daily bread and pastry supply to its cafeterias for the 2027 school year.'
 const doc={url:'https://buyer0.fixture.test/team',title:'Buyer 0 Offices',snippet:'Buyer 0 Offices operates an Oakville office for forty staff.'}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){searched.push(...b.queries);return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,q.includes('tenders')?[]:[doc]])))}
  kinds.push(b.response_kind)
  if(b.response_kind==='buyer_venues'){venuePrompt=b.prompt;return Response.json({text:JSON.stringify({venues:[
   {name:'Local jobs',domain:'jobs.fixture.test',kind:'family jobs',search_query:'jobs.fixture.test baker wanted Oakville',listing_url:null},
   {name:'Tenders',domain:'tenders.fixture.test',kind:'tender portal',search_query:'tenders.fixture.test bread supply Oakville',listing_url:tender},
  ]})})}
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville'],buyer_kind:'organisations',request_queries:[]})})
  if(b.response_kind==='buyer_requests')return Response.json({text:JSON.stringify({posts:b.prompt.includes(quote)?[{poster:null,quote,post_url:null,date_printed:null,role:'person_requesting',reply_contact:null}]:[]})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  const q=doc.title+' operates an Oakville office for forty staff.'
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:doc.title,domain:'buyer0.fixture.test',person:'Dana Ruiz',title:'Office Manager',person_source_url:doc.url,email:'dana.ruiz@buyer0.fixture.test',email_source_url:doc.url,evidence_url:doc.url,evidence_quote:q,signal:q,why:'Workplace breakfasts.',competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale bread'},{apiKey:'fixture',readPage:async url=>url===tender?{url,title:'Open tenders',page_age:null,text:'Open tenders\n'+quote}:url===doc.url?{url,title:doc.title,text:doc.title+'. Dana Ruiz, Office Manager. dana.ruiz@buyer0.fixture.test. '+doc.snippet,page_age:null}:null,onLeadVerified:l=>{saved.push(l.contact_research?.reason??'')}}))
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.deepEqual(kinds.slice(0,2).sort(),['buyer_company_plan','buyer_venues'],'both questions are asked before anything else');assert.match(venuePrompt,/Where do THESE buyers post requests or show buying intent\?/);assert.match(venuePrompt,/Wholesale bread/)
  assert.deepEqual(saved.sort(),['public_request_post','verified_work_email'],'the request found on the named site and the researched company are both saved')
  assert.ok(searched.includes('tenders.fixture.test bread supply Oakville'))
  assert.ok(!searched.some(q=>q.includes('jobs.fixture.test')),'an organisation plan does not spend its search on private job boards')
  assert.equal(r.leads.length,2)
 }finally{globalThis.fetch=real}
})
test('company research does not wait for the request boards: a slow board never delays the first company lead',async()=>{
 const real=globalThis.fetch;const searched:string[]=[];const kinds:string[]=[];const saved:string[]=[]
 const tender='https://tenders.fixture.test/open/oakville',quote='The school board invites quotations for daily bread and pastry supply to its cafeterias for the 2027 school year.'
 const doc={url:'https://buyer0.fixture.test/team',title:'Buyer 0 Offices',snippet:'Buyer 0 Offices operates an Oakville office for forty staff.'}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){for(const q of b.queries as string[])searched.push(q.includes('tenders')?'board':'company');return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,q.includes('tenders')?[]:[doc]])))}
  kinds.push(b.response_kind)
  if(b.response_kind==='buyer_venues'){return Response.json({text:JSON.stringify({venues:[{name:'Tenders',domain:'tenders.fixture.test',kind:'tender portal',search_query:'tenders.fixture.test bread supply Oakville',listing_url:tender}]})})}
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville'],buyer_kind:'organisations',request_queries:[]})})
  if(b.response_kind==='buyer_requests')return Response.json({text:JSON.stringify({posts:b.prompt.includes(quote)?[{poster:null,quote,post_url:null,date_printed:null,role:'person_requesting',reply_contact:null}]:[]})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  const q=doc.title+' operates an Oakville office for forty staff.'
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:doc.title,domain:'buyer0.fixture.test',person:'Dana Ruiz',title:'Office Manager',person_source_url:doc.url,email:'dana.ruiz@buyer0.fixture.test',email_source_url:doc.url,evidence_url:doc.url,evidence_quote:q,signal:q,why:'Workplace breakfasts.',competitive_relation:'end_buyer',status:'complete'}})})
 }
 let markSaved=()=>{};const companySaved=new Promise<void>(r=>{markSaved=r})
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale bread'},{apiKey:'fixture',readPage:async url=>url===tender?(await Promise.race([companySaved,new Promise(r=>setTimeout(r,4000))]),{url,title:'Open tenders',page_age:null,text:'Open tenders\n'+quote}):url===doc.url?{url,title:doc.title,text:doc.title+'. Dana Ruiz, Office Manager. dana.ruiz@buyer0.fixture.test. '+doc.snippet,page_age:null}:null,onLeadVerified:l=>{saved.push(l.contact_research?.reason??'');if(l.contact_research?.reason==='verified_work_email')markSaved()}}))
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.deepEqual(saved,['verified_work_email','public_request_post'],'the company lead is saved while the board is still being read')
  assert.ok(searched.includes('board')&&searched[0]==='company','the company search is sent first; the boards are searched after it has answered, so the two never compete for the search sources: '+searched.join(','))
  assert.equal(r.leads.length,2);assert.equal(r.leads[0].contact_research?.reason,'public_request_post','requests still lead the result')
 }finally{globalThis.fetch=real}
})
test('lists, datasets and junk lines are never researched, and one organisation under two names is researched once',async()=>{
 const real=globalThis.fetch;const researched:string[]=[]
 const rows=[['Town of Oakville','https://town.fixture.test/hall','Town of Oakville runs community centres with staff kitchens across the town.'],['Town of Oakville (Special Events)','https://town.fixture.test/events','Town of Oakville special events staff book catering for civic receptions.'],['Event planners in Oakville','https://list.fixture.test/planners','A directory listing many event planners with their phone numbers.'],['Ministry Staff','https://data.fixture.test/dataset/staff','This dataset includes a list of ministry staff and contact information.'],['Ikea Partnership','https://ikea.fixture.test/x','Ikea Partnership 33.33% Complete 2'],['Mosaic Events','https://mosaic.fixture.test/about','Mosaic Events plans corporate events for Oakville companies every month.']]
 const docs=rows.map(([title,url,snippet])=>({title,url,snippet}))
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){assert.match(b.prompt,/directory_or_list/);const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:docs.find(d=>d.url===p.url)!.snippet,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer',entity:'single_organisation'}))})})}
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);researched.push(buyer.company)
  return Response.json({text:JSON.stringify({action:'finish',record:{status:'not_publicly_found',competitive_relation:'end_buyer',canonical_company:null,domain:null,person:null,title:null,person_source_url:null,email:null,email_source_url:null,linkedin_url:null,evidence_url:null,evidence_quote:null,signal:null,signal_date:null,why:null,primary_business_quote:null,primary_business_source_url:null}})})
 }
 try{
  await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Wholesale bread'},{apiKey:'fixture',readPage:async url=>{const d=docs.find(x=>x.url===url);return d?{url,title:d.title,page_age:null,text:d.title+'. '+d.snippet}:null}}))
  assert.deepEqual([...new Set(researched)].sort(),['Mosaic Events','Town of Oakville'])
 }finally{globalThis.fetch=real}
})
test('#2250 two companies on the same publisher keep separate events and dates', async () => {
  const original = globalThis.fetch
  const docs = ['Northstar Offices', 'Harbor Hotel'].map((title, i) => {
    const day = new Date(Date.now() - (i + 2) * 86400_000).toISOString().slice(0, 10)
    return { title, day, url: 'https://publisher.fixture.test/news/' + i, snippet: title + ' opened a new Oakville office on ' + day + '.' }
  })
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === '/health') return Response.json(contract)
    if (!init?.body) return new Response('')
    const body = JSON.parse(String(init.body))
    if (url.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, docs])))
    if (body.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({
      seller_category: 'bread supplier', buyer_types: ['offices'], buyer_contacts: [], location: 'Oakville', search_queries: ['office teams Oakville'],
    }) })
    if (body.response_kind === 'buyer_candidates') return Response.json({ text: JSON.stringify({
      candidates: docs.map(d => ({ company: d.title, signal: d.snippet, evidence_url: d.url, buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' })),
    }) })
    const buyer = JSON.parse(body.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0])
    const d = docs.find(d => d.url === buyer.evidence_url)!
    return Response.json({ text: JSON.stringify({ action: 'finish', record: {
      domain: null, person: null, title: null, signal: d.snippet, signal_date: d.day, evidence_url: d.url,
      evidence_quote: d.snippet, competitive_relation: 'end_buyer', status: 'not_publicly_found',
    } }) })
  }
  try {
    const run = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, {
      apiKey: 'fixture', readPage: async url => {
        const doc = docs.find(d => d.url === url)
        return doc ? { url, title: doc.title, text: doc.snippet, page_age: null } : null
      },
    }))
    assert.equal(run.stop, 'end_turn', run.note ?? '')
    assert.equal(run.leads.length, 2)
    for (const d of docs) {
      const lead = run.leads.find(l => l.company === d.title)
      assert.equal(lead?.evidence_url, d.url)
      assert.equal(lead?.date, d.day)
      assert.equal(lead?.domain, null)
    }
  } finally { globalThis.fetch = original }
})

for (const knownSite of [true, false]) test('one organisation found under two names keeps the first event and the second contact, initial site known ' + knownSite, async()=>{
 const real=globalThis.fetch
 // Each page describes a different event. The second supplies only the contact
 // for the first, so its date cannot be attached to the first page's citation.
 const firstDay=new Date(Date.now()-4*86400_000).toISOString().slice(0,10)
 const secondDay=new Date(Date.now()-2*86400_000).toISOString().slice(0,10)
 const docs=[{url:'https://rockstar.fixture.test/contact',title:'Rock Star Brokerage',person:false},{url:'https://rockstar.fixture.test/about',title:'Star Homes Oakville',person:true},{url:'https://other.fixture.test/team',title:'Other Offices',person:true}]
  .map(d=>({...d,snippet:d.title+' opened a new Oakville office on '+(d.person?secondDay:firstDay)+'.'}))
 const published:Array<{company:string;person:string|null;url:string;date:string|null}>=[];const withdrawn:string[]=[]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs.map(({url,title,snippet})=>({url,title,snippet}))])))
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);const d=docs.find(x=>x.url===buyer.evidence_url)!,domain=new URL(d.url).hostname
  // the page without a person is answered slowly, so the lead with the contact is the second to finish for that website
  if(!d.person)await new Promise(r=>setTimeout(r,5));else if(domain.startsWith('rockstar'))await new Promise(r=>setTimeout(r,40))
  const quote=d.snippet
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:null,domain:d.person||knownSite?domain:null,person:d.person?'Dana Ruiz':null,title:d.person?'Office Manager':null,person_source_url:d.person?d.url:null,email:d.person?'dana.ruiz@'+domain:null,email_source_url:d.person?d.url:null,linkedin_url:null,evidence_url:d.url,evidence_quote:quote,signal:quote,signal_date:d.person?secondDay:firstDay,why:'Workplace breakfast supplies for its forty staff.',primary_business_quote:null,primary_business_source_url:null,competitive_relation:'end_buyer',status:d.person?'complete':'not_publicly_found'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',
   readPage:async url=>{const p=docs.find(d=>d.url===url);return p?{url,title:p.title,text:p.title+'. '+(p.person?'Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. ':'')+p.snippet,page_age:null}:null},
   onLeadVerified:l=>{if(l.proof==='confirmed')published.push({company:l.company,person:l.person,url:l.evidence_url,date:l.date})},onLeadWithdrawn:l=>{withdrawn.push(l.company)}}))
  assert.equal(r.stop,'end_turn',r.note??'')
  const last=new Map(published.map(p=>[p.company,p]))
  for(const gone of withdrawn)if(!published.some(p=>p.company===gone&&p.person))last.delete(gone)
  const rock=[...last.values()].filter(p=>p.url.includes('rockstar'))
  assert.equal(rock.length,1,'one lead for the one website: '+JSON.stringify([...last.values()]))
  assert.equal(rock[0].person,'Dana Ruiz','the contact found under the other name is on the lead that stayed')
  assert.equal(rock[0].url,docs[0].url)
  assert.equal(rock[0].date,firstDay,'the streamed date belongs to the page still cited')
  const merged = r.leads.find(l=>l.evidence_url===docs[0].url)
  assert.equal(merged?.date,firstDay)
  assert.equal(merged?.signal_date,firstDay)
  assert.equal(merged?.evidence_quote,docs[0].snippet)
  assert.equal(merged?.person_source_url,docs[1].url)
  assert.equal(merged?.email_source_url,docs[1].url)
  assert.ok(last.has('Other Offices'),'a different organisation is untouched')
  assert.equal(r.leads.filter(l=>l.evidence_url.includes('rockstar')&&l.proof==='confirmed').length,1,'and the finished run lists it once')
 }finally{globalThis.fetch=real}
})
// Owner decision 2026-12-12: no lead is shown and then taken back. A company appears once, when its research has confirmed it.
test('a company is shown only once its research has confirmed it: nothing is published before, so nothing is ever taken back',async()=>{
 const real=globalThis.fetch
 const docs=Array.from({length:5},(_,i)=>({url:`https://early${i}.fixture.test/about`,title:`Early ${i} Offices`,snippet:`Early ${i} Offices operates an Oakville office for forty staff.`}))
 const order:string[]=[];let withdrawn=0
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);const d=docs.find(x=>x.url===buyer.evidence_url)!,domain=new URL(d.url).hostname
  await new Promise(r=>setTimeout(r,60))   // research is slow; showing the company must not wait for it
  const quote=d.title+' operates an Oakville office for forty staff.'
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:null,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:d.url,email:'dana.ruiz@'+domain,email_source_url:d.url,linkedin_url:null,evidence_url:d.url,evidence_quote:quote,signal:quote,signal_date:null,why:'Workplace breakfast supplies for its forty staff.',primary_business_quote:null,primary_business_source_url:null,competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',
   readPage:async url=>{const p=docs.find(d=>d.url===url);return p?{url,title:p.title,text:p.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+p.snippet,page_age:null}:null},
   onLeadVerified:l=>{if(l.proof==='confirmed')order.push((l.contact_research?'final:':'early:')+l.company)},onLeadWithdrawn:()=>{withdrawn++}}))
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.equal(order.filter(x=>x.startsWith('early:')).length,0,'nothing is shown before its research: '+JSON.stringify(order))
  assert.equal(order.filter(x=>x.startsWith('final:')).length,5,'each company is published once, researched')
  assert.equal(withdrawn,0,'and nothing is taken back')
 }finally{globalThis.fetch=real}
})
test('finding companies is not held up by full research slots: the next group is classified while the first researches run',async()=>{
 const real=globalThis.fetch
 const docs=Array.from({length:12},(_,i)=>({url:`https://ahead${i}.fixture.test/about`,title:`Ahead ${i} Offices`,snippet:`Ahead ${i} Offices operates an Oakville office for forty staff.`}))
 const order:string[]=[]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){order.push('classified');const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);const d=docs.find(x=>x.url===buyer.evidence_url)!,domain=new URL(d.url).hostname
  await new Promise(r=>setTimeout(r,150))
  const quote=d.title+' operates an Oakville office for forty staff.'
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:null,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:d.url,email:'dana.ruiz@'+domain,email_source_url:d.url,linkedin_url:null,evidence_url:d.url,evidence_quote:quote,signal:quote,signal_date:null,why:'Workplace breakfast supplies for its forty staff.',primary_business_quote:null,primary_business_source_url:null,competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',
   readPage:async url=>{const p=docs.find(d=>d.url===url);return p?{url,title:p.title,text:p.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+p.snippet,page_age:null}:null},
   onLeadVerified:l=>{if(l.proof==='confirmed')order.push((l.contact_research?'final:':'early:')+l.company)},onLeadWithdrawn:()=>{}}))
  assert.equal(r.stop,'end_turn',r.note??'')
  const firstFinal=order.findIndex(x=>x.startsWith('final:'))
  assert.ok(order.slice(0,firstFinal).filter(x=>x==='classified').length>=2,'the second group was classified before the first research finished: '+JSON.stringify(order.slice(0,firstFinal+1)))
  assert.equal(order.filter(x=>x.startsWith('final:')).length,12,'and every company was still researched')
 }finally{globalThis.fetch=real}
})
test('search sources that are all resting when a search starts are asked again after a pause; the search does not fail in seconds',async()=>{
 const real=globalThis.fetch;process.env.HERMES_SEARCH_RETRY_MS='40'
 const doc={url:'https://rested.fixture.test/about',title:'Rested Offices',snippet:'Rested Offices operates an Oakville office for forty staff.'}
 let searches=0,first=0
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){searches++;first||=Date.now();return Date.now()-first<80?Response.json({error:'search_sources_unavailable'},{status:503}):Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[doc]])))}
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:doc.snippet,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:null,domain:'rested.fixture.test',person:'Dana Ruiz',title:'Office Manager',person_source_url:doc.url,email:'dana.ruiz@rested.fixture.test',email_source_url:doc.url,linkedin_url:null,evidence_url:doc.url,evidence_quote:doc.snippet,signal:doc.snippet,signal_date:null,why:'Workplace breakfast supplies for its forty staff.',primary_business_quote:null,primary_business_source_url:null,competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',
   readPage:async url=>url===doc.url?{url,title:doc.title,text:doc.title+'. Dana Ruiz, Office Manager. dana.ruiz@rested.fixture.test. '+doc.snippet,page_age:null}:null}))
  assert.equal(r.stop,'end_turn',r.note??'');assert.ok(searches>=3,'asked again after the refusals: '+searches)
  assert.equal(r.leads.filter(l=>l.proof==='confirmed').length,1)
 }finally{globalThis.fetch=real;delete process.env.HERMES_SEARCH_RETRY_MS}
})
test('a paced three-query reply arriving in 33 seconds is consumed once, with bounded retries if the bridge never answers',async()=>{
 const real=globalThis.fetch, deadline=AbortSignal.timeout, warn=console.warn
 const oldBackoff=process.env.HERMES_SEARCH_BACKOFF_MS;process.env.HERMES_SEARCH_BACKOFF_MS='1'
 const limits=new WeakMap<AbortSignal,number>(), waits:number[][]=[[],[]], notices:string[]=[]
 const targets:string[]=[]
 // Model the elapsed wait without sleeping or making external requests. The discovery code still owns every deadline.
 AbortSignal.timeout=(ms:number)=>{const s=deadline(ms);limits.set(s,ms);return s}
 const combine=AbortSignal.any
 AbortSignal.any=signals=>{const s=combine(signals);for(const source of signals)if(limits.has(source))limits.set(s,limits.get(source)!);return s}
 console.warn=(...args:unknown[])=>{notices.push(args.join(' '))}
 const receipt='A team of forty staff works at the test office.'
 let consumed=false
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  if(u.pathname==='/')return new Response('',{status:404})
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){
   const qs:string[]=b.queries,key=JSON.stringify(qs)
   if(qs.length===3&&targets.length<2&&!targets.includes(key))targets.push(key)
   const n=targets.indexOf(key)
   if(n>=0){
    const ms=limits.get(init!.signal!)??0;waits[n].push(ms)
    if(n===1||ms<33000)throw new DOMException('Time expired','TimeoutError')
   }
   return Response.json(Object.fromEntries(qs.map(q=>[q,n===0?[{title:'Test Offices',url:'https://teams.fixture.test/people',snippet:receipt}]:[]])))
  }
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bakery',buyer_types:['offices'],buyer_contacts:['Manager'],location:'Oakville',search_queries:Array.from({length:9},(_,i)=>`office buildings in district ${i} Oakville`)})})
  if(b.response_kind==='buyer_candidates'){if(b.prompt.includes(receipt))consumed=true;return Response.json({text:'{"candidates":[]}'})}
  return Response.json({text:'{"requests":[]}'})
 }
 try{
  await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'Oakville offices',offer:'Office bakery catering'},{apiKey:'fixture',readPage:async()=>null}))
  assert.equal(targets.length,2,'both multi-query requests dispatched')
  assert.equal(waits[0].length,1,'an answer on the way must not be requeued')
  assert.ok(consumed,'the late page reaches classification')
  assert.equal(waits[1].length,5,'four retries for real timeouts')
  assert.ok(waits[1].every(v=>v>0)&&waits[1].reduce((x,y)=>x+y,0)<=100000,'same total normal network wait')
  assert.equal(notices.filter(x=>x.includes('buyer_search_batch_dropped')&&x.includes('timeout')).length,1)
 }finally{
  globalThis.fetch=real;AbortSignal.timeout=deadline;AbortSignal.any=combine;console.warn=warn
  if(oldBackoff===undefined)delete process.env.HERMES_SEARCH_BACKOFF_MS;else process.env.HERMES_SEARCH_BACKOFF_MS=oldBackoff
 }
})
test('a search batch that times out or cannot be reached is asked again with a pause instead of being lost',async()=>{
 const real=globalThis.fetch;process.env.HERMES_SEARCH_BACKOFF_MS='5'
 const doc={url:'https://retry.fixture.test/about',title:'Retry Offices',snippet:'Retry Offices operates an Oakville office for forty staff.'}
 let searches=0;const failedOnce=new Set<string>()
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){searches++;const key=b.queries.join('|');if(!failedOnce.has(key)){failedOnce.add(key);throw new TypeError('fetch failed')}return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[doc]])))}
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:doc.snippet,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:null,domain:'retry.fixture.test',person:'Dana Ruiz',title:'Office Manager',person_source_url:doc.url,email:'dana.ruiz@retry.fixture.test',email_source_url:doc.url,linkedin_url:null,evidence_url:doc.url,evidence_quote:doc.snippet,signal:doc.snippet,signal_date:null,why:'Workplace breakfast supplies for its forty staff.',primary_business_quote:null,primary_business_source_url:null,competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',
   readPage:async url=>url===doc.url?{url,title:doc.title,text:doc.title+'. Dana Ruiz, Office Manager. dana.ruiz@retry.fixture.test. '+doc.snippet,page_age:null}:null}))
  assert.equal(r.stop,'end_turn',r.note??'');assert.equal(r.leads.filter(l=>l.proof==='confirmed').length,1);assert.ok(searches>=2)
 }finally{globalThis.fetch=real;delete process.env.HERMES_SEARCH_BACKOFF_MS}
})
test('the company search starts on the plan alone: it never waits for the list of sites where buyers post requests',async()=>{
 const real=globalThis.fetch;const events:string[]=[]
 const doc={url:'https://plan0.fixture.test/team',title:'Plan 0 Offices',snippet:'Plan 0 Offices operates an Oakville office for forty staff.'}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){events.push('search');return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[doc]])))}
  if(b.response_kind==='buyer_venues'){await new Promise(r=>setTimeout(r,250));events.push('venues answered');return Response.json({text:JSON.stringify({venues:[]})})}
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville'],buyer_kind:'organisations',request_queries:[]})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:doc.snippet,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:null,domain:'plan0.fixture.test',person:'Dana Ruiz',title:'Office Manager',person_source_url:doc.url,email:'dana.ruiz@plan0.fixture.test',email_source_url:doc.url,linkedin_url:null,evidence_url:doc.url,evidence_quote:doc.snippet,signal:doc.snippet,signal_date:null,why:'Workplace breakfast supplies for its forty staff.',primary_business_quote:null,primary_business_source_url:null,competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',
   readPage:async url=>url===doc.url?{url,title:doc.title,text:doc.title+'. Dana Ruiz, Office Manager. dana.ruiz@plan0.fixture.test. '+doc.snippet,page_age:null}:null}))
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.ok(events.indexOf('search')>=0&&events.indexOf('search')<events.indexOf('venues answered'),'searching began before the venues were answered: '+JSON.stringify(events))
 }finally{globalThis.fetch=real}
})
test('a running search reports what it has found and is checking before its first lead, and never lists a confirmed company as still open',async()=>{
 const real=globalThis.fetch;const said:{found:number;checking:number;confirmed:number;companies:{name:string;state:string}[]}[]=[];let firstLeadAt=-1
 const docs=Array.from({length:4},(_,i)=>({url:`https://live${i}.fixture.test/about`,title:`Live ${i} Offices`,snippet:`Live ${i} Offices operates an Oakville office for forty staff.`}))
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);const d=docs.find(x=>x.url===buyer.evidence_url)!,domain=new URL(d.url).hostname
  await new Promise(r=>setTimeout(r,40))
  const quote=d.title+' operates an Oakville office for forty staff.'
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:null,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:d.url,email:'dana.ruiz@'+domain,email_source_url:d.url,linkedin_url:null,evidence_url:d.url,evidence_quote:quote,signal:quote,signal_date:null,why:'Workplace breakfast supplies for its forty staff.',primary_business_quote:null,primary_business_source_url:null,competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',
   readPage:async url=>{const p=docs.find(d=>d.url===url);return p?{url,title:p.title,text:p.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+p.snippet,page_age:null}:null},
   onLeadVerified:()=>{if(firstLeadAt<0)firstLeadAt=said.length},onDiscoveryProgress:p=>{said.push(JSON.parse(JSON.stringify(p)))}}))
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.ok(firstLeadAt>=2,'progress was reported before the first lead: '+firstLeadAt)
  assert.equal(said[0].found,4);assert.equal(said[0].companies.length,4,'all four are named as soon as they are found')
  assert.ok(said.slice(0,firstLeadAt).some(p=>p.checking>0),'and the ones being checked are marked')
  assert.deepEqual(said.at(-1),{found:4,checking:0,confirmed:4,companies:[]},'at the end every company is a lead and none is left open')
 }finally{globalThis.fetch=real}
})

test('one rejected subscription completion is retried without charge, then that company is skipped without failing companies already found',async()=>{
 const real=globalThis.fetch,realWarn=console.warn;const warned:Record<string,unknown>[]=[];console.warn=(line:unknown)=>{try{warned.push(JSON.parse(String(line)))}catch{}}
 const docs=Array.from({length:2},(_,i)=>({url:`https://refusal${i}.fixture.test/team`,title:`Refusal ${i} Offices`,snippet:`Refusal ${i} Offices operates an Oakville office for forty staff.`}))
 let rejected=0
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})})
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);const d=docs.find(x=>x.url===buyer.evidence_url)!
  if(d===docs[0]&&rejected++<2)return Response.json({error:'invalid_completion'},{status:400})
  const domain=new URL(d.url).hostname,quote=d.title+' operates an Oakville office for forty staff.'
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:d.title,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:d.url,email:'dana.ruiz@'+domain,email_source_url:d.url,evidence_url:d.url,evidence_quote:quote,signal:quote,why:'Workplace breakfasts.',competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const saved:string[]=[]
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',readPage:async url=>{const d=docs.find(x=>x.url===url);return d?{url,title:d.title,text:d.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+d.snippet,page_age:null}:null},onLeadVerified:l=>{saved.push(l.company)}}))
  assert.equal(r.stop,'end_turn',r.note??'');assert.deepEqual(saved,[docs[1].title]);assert.equal(rejected,2,'one retry, then stop asking for this company')
  assert.ok(warned.some(w=>w.type==='buyer_completion_rejected'&&w.stage==='buyer_research_turn'&&w.status===400&&w.retry===true))
  assert.ok(warned.some(w=>w.type==='buyer_research_unavailable'&&w.candidate===1&&w.status===400),'the skipped candidate is recorded by its position')
  assert.doesNotMatch(JSON.stringify(warned),/Refusal [01] Offices|Oakville|fixture\.test/)
 }finally{globalThis.fetch=real;console.warn=realWarn}
})

for(const mode of ['local research','country verifier'] as const)test(`the outage fallback keeps company discovery without sending the private offer or brief to public search (${mode})`,async t=>{
 const legacy=mode==='country verifier', place=legacy?'Canada':'Oakville'
 if(legacy){
  const agent=process.env.DAZL_BUYER_RESEARCH_AGENT, osm=process.env.DAZL_OSM_SOURCES
  process.env.DAZL_BUYER_RESEARCH_AGENT='0'
  process.env.DAZL_OSM_SOURCES='0'
  t.after(()=>{
   if(agent===undefined)delete process.env.DAZL_BUYER_RESEARCH_AGENT;else process.env.DAZL_BUYER_RESEARCH_AGENT=agent
   if(osm===undefined)delete process.env.DAZL_OSM_SOURCES;else process.env.DAZL_OSM_SOURCES=osm
  })
 }
 const real=globalThis.fetch,realInfo=console.info;const planEvents:Array<Record<string,unknown>>=[];const docs=[{url:'https://fallback.fixture.test/team',title:'Fallback Offices',snippet:'Fallback Offices operates an Oakville office for forty staff.'}];let plans=0
 const offer='Blue Orchard catering pilot', query='Heads of operations at offices planning the Sealed Meridian rollout'
 const privateWords=[...`${offer} ${query}`.matchAll(/[a-z]{4,}/gi)].map(([word])=>word)
 const privateText=new RegExp(`\\b(?:${privateWords.join('|')})\\b`,'i')
 const venueListing='https://requests.fixture.test/notices'
 const text=legacy?docs[0].snippet:docs[0].title+'. Dana Ruiz, Office Manager. dana.ruiz@fallback.fixture.test. '+docs[0].snippet
 const publicQueries:string[]=[], publicSearchBodies:string[]=[], unexpectedRequests:string[]=[]
 let researchTurns=0, venueReads=0
 console.info=(...args:unknown[])=>{try{const event=JSON.parse(String(args[0]));if(event.type==='buyer_search_plan')planEvents.push(event)}catch{}}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(input instanceof Request?input.url:String(input))
  const method=init?.method??(input instanceof Request?input.method:'GET')
  if(u.href==='http://hermes.fixture.test:8900/health'&&method==='GET')return Response.json(contract)
  if(u.href==='http://search.fixture.test:8001/'&&method==='GET'&&!init?.body)return new Response(null,{status:204})
  if(u.href==='http://search.fixture.test:8001/search'&&method==='POST'){
   const body=String(init?.body)
   publicSearchBodies.push(body)
   const {queries}=JSON.parse(body) as {queries:string[]}
   publicQueries.push(...queries)
   return Response.json(Object.fromEntries(queries.map(q=>[q,q===`${place} business directory`?docs:[]])))
  }
  if(u.href===docs[0].url&&method==='GET'&&!init?.body)return new Response(`<article>${text}</article>`,{headers:{'Content-Type':'text/html'}})
  if(u.href!=='http://hermes.fixture.test:8900/api/hermes/analyze'||method!=='POST'){
   unexpectedRequests.push(u.href)
   return new Response(null,{status:404})
  }
  const b=JSON.parse(String(init?.body))
  if(b.response_kind==='buyer_venues')return Response.json({text:JSON.stringify({venues:[{name:'Requests Board',domain:'requests.fixture.test',kind:'procurement',search_query:`site:requests.fixture.test ${query}`,listing_url:venueListing}]})})
  if(b.response_kind==='buyer_company_plan'){plans++;return Response.json({error:'completion_unavailable'},{status:502})}
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  if(b.response_kind==='buyer_requests')return Response.json({text:'{"posts":[]}'})
  if(b.response_kind!==(legacy?'buyer_verification':'buyer_research_turn')){
   unexpectedRequests.push(`completion ${b.response_kind}`)
   return new Response(null,{status:404})
  }
  if(++researchTurns===1&&!legacy)return Response.json({text:JSON.stringify({action:'search',queries:[`${docs[0].title} ${offer}`]})})
  const quote=docs[0].snippet
  const contact=legacy?{}:{person:'Dana Ruiz',title:'Office Manager',person_source_url:docs[0].url,email:'dana.ruiz@fallback.fixture.test',email_source_url:docs[0].url}
  const record={canonical_company:docs[0].title,domain:'fallback.fixture.test',...contact,evidence_url:docs[0].url,evidence_quote:quote,signal:quote,why:'Workplace breakfasts.',competitive_relation:'end_buyer',status:legacy?'partial':'complete'}
  return Response.json({text:JSON.stringify(legacy?record:{action:'finish',record})})
 }
 try{
  const saved:string[]=[],locations:string[]=[]
  const geography=legacy?{market:{country:'CA'}}:{location:place}
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query,offer,...geography},{apiKey:'fixture',readPage:async url=>{
   if(url===venueListing)venueReads++
   return url===docs[0].url?{...docs[0],text,page_age:null}:null
  },onPlan:p=>{locations.push(p.location)},onLeadVerified:l=>{saved.push(l.company)}}))
  t.diagnostic(`Public search received ${publicQueries.length} queries; company planning made ${plans} attempts; ${saved.length} company was published from the fixture page.`)
  assert.equal(publicSearchBodies.join('\n').match(privateText)?.[0],undefined,'public search bodies contain no private fixture words')
  assert.equal(venueReads,0,'the fallback does not read the planned request board')
  assert.deepEqual(unexpectedRequests,[])
  assert.ok(publicQueries.some(q=>q.includes('business directory'))&&publicQueries.every(q=>q.includes(place)),'all public queries use the independent geography')
  assert.ok(researchTurns>0)
  assert.ok(publicQueries.every(q=>!q.includes(docs[0].title)),'the fallback does not run company-specific follow-up searches')
  assert.equal(r.stop,'end_turn',r.note??'');assert.deepEqual(saved,[docs[0].title]);assert.equal(plans,2,'one retry, then the failed planning source is skipped');assert.deepEqual(locations,[place],'separate geography survives the planning-source fallback')
  assert.equal(planEvents.length,1)
  assert.doesNotMatch(JSON.stringify(planEvents),/Oakville|Canada|Blue Orchard|Sealed Meridian/i)
 }finally{globalThis.fetch=real;console.info=realInfo}
})

for (const scenario of [
 {name:'the outage fallback does not depend on a location mentioned only in the private brief',input:{query:'Find buyers in Toronto, Canada for the Copper Lantern pilot'},failure:'buyer_completion_unavailable'},
 // Italy is a country marker only in the final segment, so checking after appending the market would miss it.
 {name:'the outage fallback rejects conflicting explicit and market countries before public search',input:{query:'Find office buyers',offer:'Workplace catering',location:'Rome, Italy',market:{country:'CA'}},failure:'buyer_market_mismatch'},
] as const) test(scenario.name,async t=>{
 const real=globalThis.fetch
 const publicQueries:string[]=[], unexpectedRequests:string[]=[]
 globalThis.fetch=async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:String(input))
  const method=init?.method??(input instanceof Request?input.method:'GET')
  if(url.href==='http://hermes.fixture.test:8900/health'&&method==='GET')return Response.json(contract)
  if(url.href==='http://search.fixture.test:8001/search'&&method==='POST'){
   const {queries}=JSON.parse(String(init?.body)) as {queries:string[]}
   publicQueries.push(...queries)
   return Response.json(Object.fromEntries(queries.map(q=>[q,[]])))
  }
  if(url.href!=='http://hermes.fixture.test:8900/api/hermes/analyze'||method!=='POST'){
   unexpectedRequests.push(url.href)
   return new Response(null,{status:404})
  }
  const body=JSON.parse(String(init?.body))
  if(body.response_kind==='buyer_venues')return Response.json({text:JSON.stringify({venues:[]})})
  if(body.response_kind!=='buyer_company_plan'){
   unexpectedRequests.push(`completion ${body.response_kind}`)
   return new Response(null,{status:404})
  }
  return Response.json({error:'completion_unavailable'},{status:502})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery(scenario.input,{apiKey:'fixture'}))
  t.diagnostic(`Public search received ${publicQueries.length} queries; the search returned ${r.stop}.`)
  assert.deepEqual(publicQueries,[])
  assert.deepEqual(unexpectedRequests,[])
  assert.equal(r.stop,'error')
  assert.equal(r.failure?.message,scenario.failure)
 }finally{globalThis.fetch=real}
})

test('a transient planning source failure retries once and then uses the successful answer',async()=>{
 const real=globalThis.fetch,realWarn=console.warn;const warned:Array<Record<string,unknown>>=[];const docs=[{url:'https://retry.fixture.test/team',title:'Retry Offices',snippet:'Retry Offices operates in Oakville with forty staff.'}];let plans=0
 console.warn=(...args:unknown[])=>{try{warned.push(JSON.parse(String(args[0])))}catch{}}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body));if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  if(b.response_kind==='buyer_venues')return Response.json({text:JSON.stringify({venues:[]})})
  if(b.response_kind==='buyer_company_plan'){if(plans++===0)return Response.json({error:'completion_unavailable'},{status:502});return Response.json({text:JSON.stringify({seller_category:'office catering',buyer_kind:'organisations',request_queries:[],buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['offices Oakville']})})}
  if(b.response_kind==='buyer_candidates'){const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:docs[0].snippet,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})}
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:docs[0].title,domain:'retry.fixture.test',person:'Dana Ruiz',title:'Office Manager',person_source_url:docs[0].url,email:'dana.ruiz@retry.fixture.test',email_source_url:docs[0].url,evidence_url:docs[0].url,evidence_quote:docs[0].snippet,signal:docs[0].snippet,why:'Office catering fit.',competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{const saved:string[]=[];const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'office catering Oakville',offer:'Breakfast for offices'},{apiKey:'fixture',readPage:async url=>url===docs[0].url?{...docs[0],text:`${docs[0].title}. Dana Ruiz, Office Manager. dana.ruiz@retry.fixture.test. ${docs[0].snippet}`,page_age:null}:null,onLeadVerified:l=>{saved.push(l.company)}}));assert.equal(r.stop,'end_turn');assert.equal(plans,2);assert.deepEqual(saved,[docs[0].title]);assert.ok(!warned.some(w=>w.type==='buyer_plan_source_unavailable'))}
 finally{globalThis.fetch=real;console.warn=realWarn}
})

test('one unavailable classification batch is skipped while later source evidence is classified and researched',async()=>{
 const real=globalThis.fetch
 const docs=Array.from({length:8},(_,i)=>({url:`https://batch${i}.fixture.test/team`,title:`Batch ${i} Offices`,snippet:`Batch ${i} Offices operates in Oakville with forty staff.`}))
 let rejected=0
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  if(b.response_kind==='buyer_venues')return Response.json({text:JSON.stringify({venues:[]})})
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'office catering',buyer_kind:'organisations',request_queries:[],buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['offices Oakville']})})
  if(b.response_kind==='buyer_candidates'){
   const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1])
   if(batch.some((p:{title:string})=>p.title===docs[0].title)&&rejected++<2)return Response.json({error:'completion_unavailable'},{status:502})
   return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title,evidence_url:p.url,signal:p.title+' operates in Oakville with forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})
  }
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]);const d=docs.find(x=>x.url===buyer.evidence_url)!
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:d.title,domain:new URL(d.url).hostname,person:'Dana Ruiz',title:'Office Manager',person_source_url:d.url,email:`dana.ruiz@${new URL(d.url).hostname}`,email_source_url:d.url,evidence_url:d.url,evidence_quote:d.snippet,signal:d.snippet,why:'Office catering fit.',competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const saved:string[]=[]
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'office catering Oakville',offer:'Breakfast for offices'},{apiKey:'fixture',readPage:async url=>{const d=docs.find(x=>x.url===url);return d?{url,title:d.title,text:`${d.title}. Dana Ruiz, Office Manager. dana.ruiz@${new URL(url).hostname}. ${d.snippet}`,page_age:null}:null},onLeadVerified:l=>{saved.push(l.company)}}))
  assert.equal(r.stop,'end_turn',r.note??'');assert.equal(rejected,2);assert.ok(saved.length>0,'a later batch still publishes verified buyers');assert.ok(saved.every(name=>!docs.slice(0,6).some(d=>d.title===name)),'the unavailable batch is not guessed or published')
 }finally{globalThis.fetch=real}
})

test('multibyte pages are classified once each inside the gateway byte limit', async () => {
  const real = globalThis.fetch
  const pages = Array.from({ length: 6 }, (_, i) => ({ title: 'Atelier ' + i, url: 'https://atelier.fixture.test/' + i, snippet: 'Atelier' }))
  const classified: string[] = []
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json(contract)
    if (u.pathname === '/') return new Response(null)
    const body = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(body.queries.map((q: string) => [q, pages])))
    if (body.response_kind === 'buyer_company_plan') return Response.json({text:JSON.stringify({
      seller_category: 'office equipment', buyer_types: ['studios'], buyer_contacts: ['Manager'], location: 'Paris', search_queries:['studio offices Paris'],
    })})
    if (body.response_kind === 'buyer_candidates') {
      assert.ok(Buffer.byteLength(body.prompt) <= 32000)
      classified.push(...JSON.parse(body.prompt.split('EVIDENCE: ')[1]).map((row: { url: string }) => row.url))
    }
    return Response.json({text:'{"candidates":[]}'})
  }
  try {
    const result = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query:'Studios in Paris', offer:'Office equipment' }, {
      apiKey:'fixture', readPage:async url=>({ url, title:'Atelier', text:'資料'.repeat(100) + '"studio" '.repeat(340), page_age:null }),
    }))
    assert.equal(result.stop, 'end_turn', result.note ?? '')
    assert.deepEqual(classified.sort(), pages.map(p => p.url).sort())
  } finally { globalThis.fetch = real }
})

test('a personal Codex batch is attempted only once when the search service declines', async () => {
  const { withChatgptTest } = await import('../lib/llm/chatgpt-test.ts')
  const real = globalThis.fetch
  const settings = { DAZL_CHATGPT_TEST_USERS:'private', HERMES_SEARCH_SINGLE_ATTEMPT:'1', HERMES_SEARCH_RETRY_MS:'1', HERMES_SEARCH_BACKOFF_MS:'1', DAZL_SEARCH_QUERIES:'3' }
  const prior = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]))
  Object.assign(process.env, settings)
  let attempts = 0
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input))
    if (u.pathname === '/health') return Response.json({ ...contract, codex_test: true })
    if (u.pathname === '/') return new Response(null)
    if (u.hostname === 'search.fixture.test') {
      attempts++
      return new Response(null, { status: 503 })
    }
    const body = JSON.parse(String(init?.body))
    assert.equal(body.transport, 'codex')
    return Response.json({model:'chatgpt-codex',text:JSON.stringify({
      seller_category:'office equipment', buyer_types:['studios'], buyer_contacts:['Manager'], location:'Paris', search_queries:['studio offices Paris'],
    })})
  }
  try {
    await withChatgptTest('private', () => runWithoutAccountSpend('test', () => runHermesDiscovery({query:'Studios in Paris',offer:'Office equipment'}, {apiKey:'fixture',readPage:async()=>null})))
    assert.equal(attempts, 1)
  } finally {
    globalThis.fetch = real
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('a wide search keeps healthy replies and honours a source cooldown for all queued groups', async () => {
 const old = process.env.DAZL_SEARCH_QUERIES
 process.env.DAZL_SEARCH_QUERIES='18'
 const real=globalThis.fetch, warn=console.warn
 const dropped: Array<{status:string|number;queries:number}>=[]
 const queries=['studio office lunch Oakville','workshops Oakville']
 const doc={url:'https://working.fixture.test/team',title:'Working Office',snippet:'Working Office runs a local studio.'}
 let attempts=0, classified=false
 console.warn=(value: unknown)=>{
  if(typeof value==='string'&&value.includes('buyer_search_batch_dropped'))dropped.push(JSON.parse(value))
 }
 globalThis.fetch=async (input,init)=>{
  const url=new URL(String(input))
  if(url.pathname==='/health')return Response.json(contract)
  if(url.pathname==='/')return new Response(null)
  const body=JSON.parse(String(init?.body))
  if(url.hostname==='search.fixture.test'){
   attempts++
   if(attempts===1)return new Response(null,{status:429,headers:{'Retry-After':'300'}})
   return Response.json(Object.fromEntries(body.queries.map((q:string)=>[q,[doc]])))
  }
  if(body.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({
   seller_category:'bakery',buyer_types:['offices','studios','workshops'],buyer_contacts:['Manager'],location:'Oakville',search_queries:queries,
  })})
  if(body.response_kind==='buyer_candidates'){
   if(body.prompt.includes(doc.url))classified=true
   return Response.json({text:'{"candidates":[]}'})
  }
  return Response.json({text:'{"requests":[]}'})
 }
 try{
  await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'Oakville offices',offer:'Office bakery catering'},
   {apiKey:'fixture',readPage:async()=>null}))
  assert.equal(attempts,3,'only the concurrent requests already dispatched')
  assert.equal(classified,true,'the sibling answer still reaches classification')
  assert.equal(dropped.filter(x=>x.status===429).length,1)
  assert.ok(dropped.some(x=>x.status==='cooldown'))
 }finally{
  globalThis.fetch=real
  console.warn=warn
  if(old===undefined)delete process.env.DAZL_SEARCH_QUERIES
  else process.env.DAZL_SEARCH_QUERIES=old
 }
})

for (const cached of ['failure', 'success', 'empty']) test('company search keeps usable answers across a partial outage (cached '+cached+')', async t=>{
 const real=globalThis.fetch, retry=process.env.HERMES_SEARCH_RETRY_MS
 t.after(()=>{globalThis.fetch=real;if(retry===undefined)delete process.env.HERMES_SEARCH_RETRY_MS;else process.env.HERMES_SEARCH_RETRY_MS=retry})
 process.env.HERMES_SEARCH_RETRY_MS='1'
 const domain='northwind.fixture.test', company='Northwind Offices'
 const home={url:'https://'+domain+'/',title:company,snippet:company+' operates an Oakville office for forty staff.'}
 const team={url:home.url+'team',title:company+' team',snippet:'Dana Ruiz, Office Manager. dana.ruiz@'+domain+'.'}
 const broken='Northwind office management directory', healthy='Northwind office team'
 const asked:string[]=[], feedback:Array<{error?:string;search_results?:{url:string}[]}>=[]
 const answer=(body:unknown)=>Response.json({text:JSON.stringify(body)})
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){
   asked.push(...b.queries)
   if(b.queries.includes(broken))return Response.json({error:'search_sources_unavailable'},{status:503})
   return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,q===healthy?(cached==='empty'?[]:[team]):[home]])))
  }
  if(b.response_kind==='buyer_company_plan')return answer({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville']})
  if(b.response_kind==='buyer_candidates')return answer({candidates:[{company,evidence_url:home.url,signal:home.snippet,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}]})
  feedback.push(JSON.parse(b.prompt.split('LAST TOOL/VALIDATION RESULT: ')[1].split('\n')[0]))
  if(feedback.length===1)return answer({action:'search',queries:[cached==='failure'?broken:healthy]})
  if(feedback.length===2)return answer({action:'search',queries:[broken,healthy]})
  const found=feedback.at(-1)?.search_results?.some(p=>p.url===team.url)
  const contact=found?{person:'Dana Ruiz',title:'Office Manager',person_source_url:team.url,email:'dana.ruiz@'+domain,email_source_url:team.url}:{}
  return answer({action:'finish',record:{canonical_company:company,domain,...contact,evidence_url:home.url,evidence_quote:home.snippet,signal:home.snippet,why:'Workplace breakfast supplies.',competitive_relation:'end_buyer',status:found?'complete':'not_publicly_found'}})
 }
 const result=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',readPage:async url=>{
  const page=[home,team].find(p=>p.url===url)
  return page?{url,title:page.title,text:page.title+'. '+page.snippet,page_age:null}:null
 }}))
 assert.equal(result.stop,'end_turn',result.note??'')
 assert.equal(asked.filter(q=>q===broken).length,2,'one initial attempt and its bounded retry')
 assert.equal(asked.filter(q=>q===healthy).length,1,'the available source is never queried again')
 if(cached==='empty'){assert.match(feedback[2].error??'',/unavailable/);return}
 assert.deepEqual(feedback[2].search_results?.map(p=>p.url),[team.url])
 assert.equal(result.leads[0]?.email,'dana.ruiz@'+domain)
 assert.equal(result.leads[0]?.email_source_url,team.url)
})
