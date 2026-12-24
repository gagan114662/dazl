// A local size limit can skip one company. Losing a metered reply
// leaves an unknown charge and stops all further research.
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
const {outcomeInputs}=await import('../lib/scan/progress.ts')
test('an oversized source skips one company and explains the partial results',async()=>{
 const real=globalThis.fetch;const saved:string[]=[];let active=0,peak=0
 const docs=Array.from({length:6},(_,i)=>({url:`https://buyer${i}.fixture.test/team`,title:`Buyer ${i} Offices`,snippet:`Buyer ${i} Offices operates an Oakville office for forty staff.`}))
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
  if(agent&&domain==='buyer3.fixture.test')return Response.json({model:contract.model,usage:{input_tokens:40,output_tokens:20},text:JSON.stringify({action:'read',url:'https://buyer3.fixture.test/about'})})
  const official=docs.find(d=>d.url===buyer.evidence_url)!.title
  const record={canonical_company:official,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:buyer.evidence_url,email:'dana.ruiz@'+domain,email_source_url:buyer.evidence_url,evidence_url:buyer.evidence_url,evidence_quote:official+' operates an Oakville office for forty staff.',signal:official+' operates an Oakville office for forty staff.',why:'Workplace breakfast supplies for its forty staff.',competitive_relation:'end_buyer',status:'complete'}
  return Response.json({text:JSON.stringify(agent?{action:'finish',record}:record)})
 }
 try{
  const proofs:string[]=[]
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',readPage:async url=>{
    if(url==='https://buyer3.fixture.test/about')return {url,title:'X'.repeat(32000),text:'About the company',page_age:null}
    const p=docs.find(d=>d.url===url);return p?{url,title:p.title,text:p.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+p.snippet,page_age:null}:null
  },onLeadVerified:l=>{proofs.push(l.proof);saved.push(l.company)}}))
  assert.ok(proofs.every(proof=>proof==='confirmed'))
  assert.equal(r.stop,'end_turn',r.note??'');assert.equal(new Set(saved).size,5,'the five other companies are saved');assert.ok(!saved.some(c=>c.startsWith('Buyer 3 ')))
  assert.deepEqual(r.cut_short,['companies_unchecked'])
  const said=outcomeInputs({discover:{stop:r.stop,cut_short:r.cut_short}},[{collector:'search:claude_discover',status:'ok',detail:null}] as never,'done').partial_sources.join(' ')
  assert.match(said,/some companies could not be checked, so the search finished with the leads it had/)
 }finally{globalThis.fetch=real}
})
test('a search with no company breaking carries no such note',async()=>{
 const real=globalThis.fetch;const saved:string[]=[];let active=0,peak=0
 const docs=Array.from({length:6},(_,i)=>({url:`https://buyer${i}.fixture.test/team`,title:`Buyer ${i} Offices`,snippet:`Buyer ${i} Offices operates an Oakville office for forty staff.`}))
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
  assert.equal(r.stop,'end_turn',r.note??'');assert.equal(new Set(saved).size,6);assert.equal(r.cut_short,undefined)
 }finally{globalThis.fetch=real}
})
test('a lost native research reply stops the search with uncertain accounting',async()=>{
 const real=globalThis.fetch;const saved:string[]=[];let active=0,peak=0
 const docs=Array.from({length:6},(_,i)=>({url:`https://buyer${i}.fixture.test/team`,title:`Buyer ${i} Offices`,snippet:`Buyer ${i} Offices operates an Oakville office for forty staff.`}))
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
  if(agent)throw new TypeError('fetch failed')
  const official=docs.find(d=>d.url===buyer.evidence_url)!.title
  const record={canonical_company:official,domain,person:'Dana Ruiz',title:'Office Manager',person_source_url:buyer.evidence_url,email:'dana.ruiz@'+domain,email_source_url:buyer.evidence_url,evidence_url:buyer.evidence_url,evidence_quote:official+' operates an Oakville office for forty staff.',signal:official+' operates an Oakville office for forty staff.',why:'Workplace breakfast supplies for its forty staff.',competitive_relation:'end_buyer',status:'complete'}
  return Response.json({text:JSON.stringify(agent?{action:'finish',record}:record)})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'bakery Oakville',offer:'Office bakery catering'},{apiKey:'fixture',readPage:async url=>{const p=docs.find(d=>d.url===url);return p?{url,title:p.title,text:p.title+'. Dana Ruiz, Office Manager. dana.ruiz@'+new URL(url).hostname+'. '+p.snippet,page_age:null}:null},onLeadVerified:l=>{assert.equal(l.proof,'confirmed');saved.push(l.company)}}))
  assert.equal(r.stop,'error');assert.equal(r.note,'accounting_uncertain');assert.equal(saved.length,0)
 }finally{globalThis.fetch=real}
})
test('buyers planned as private people whose public requests turn up nothing are then looked for as organisations: the search does not end empty',async()=>{
 const real=globalThis.fetch;const saved:string[]=[];let active=0,peak=0
 const docs=Array.from({length:6},(_,i)=>({url:`https://buyer${i}.fixture.test/team`,title:`Buyer ${i} Offices`,snippet:`Buyer ${i} Offices operates an Oakville office for forty staff.`}))
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,docs])))
  assert.equal(u.hostname,'hermes.fixture.test','no OSM or paid service')
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'bread supplier',buyer_types:['offices'],buyer_contacts:['Office Manager'],location:'Oakville',search_queries:['office teams Oakville'],buyer_kind:'individuals',request_queries:['looking for bread Oakville']})})
  if(b.response_kind==='buyer_candidates'){
   const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);return Response.json({text:JSON.stringify({candidates:batch.map((p:{title:string;url:string})=>({company:p.title+(p.url===docs[0].url?', Inc.':''),evidence_url:p.url,signal:p.title+' operates an Oakville office for forty staff.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})
  }
  if(b.response_kind==='buyer_requests')return Response.json({text:JSON.stringify({posts:[]})})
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
  assert.equal(r.stop,'end_turn',r.note??'');assert.equal(new Set(saved).size,6,'the organisations the plan named are researched')
 }finally{globalThis.fetch=real}
})

// One organisation, one lead: a second name found on a page of the first one's own website is that organisation, whether
// the first is confirmed or held for review.
test('a second name whose page is on the first lead\'s own website is not listed again', async () => {
  const real = globalThis.fetch
  const site = 'https://hallco.fixture.test', saved: string[] = [], withdrawn: string[] = []
  const pages = [{ url: site + '/about', title: 'Hallco Conference Centre', snippet: 'Hallco Conference Centre hosts forty staff in Oakville.' }, { url: site + '/weddings', title: 'Hallco Conference & Banquet Centre', snippet: 'Hallco Conference & Banquet Centre hosts events in Oakville.' }]
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input)); if (u.pathname === '/health') return Response.json(contract)
    const b = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(b.queries.map((q: string) => [q, pages])))
    if (b.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({ seller_category: 'bread supplier', buyer_types: ['venues'], buyer_contacts: ['Manager'], location: 'Oakville', search_queries: ['venues Oakville'] }) })
    if (b.response_kind === 'buyer_candidates') { const batch = JSON.parse(b.prompt.split('EVIDENCE: ')[1]); return Response.json({ text: JSON.stringify({ candidates: batch.map((p: { title: string; url: string }) => ({ company: p.title, evidence_url: p.url, signal: p.title + ' hosts forty staff in Oakville.', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' })) }) }) }
    const buyer = JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]), page = pages.find(p => p.url === buyer.evidence_url)!
    return Response.json({ text: JSON.stringify({ action: 'finish', record: { canonical_company: page.title, domain: page.url.endsWith('/weddings') ? null : 'hallco.fixture.test', person: null, title: null, person_source_url: null, email: null, email_source_url: null, evidence_url: page.url, evidence_quote: page.snippet, signal: page.snippet, why: 'Hosts staff and events.', competitive_relation: 'end_buyer', status: 'complete' } }) })
  }
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, {
      apiKey: 'fixture', readPage: async url => { const p = pages.find(d => d.url === url); return p ? { url, title: p.title, text: p.title + '. ' + p.snippet, page_age: null } : null },
      onLeadVerified: l => { saved.push(l.company) }, onLeadWithdrawn: l => { withdrawn.push(l.company) } }))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(new Set(saved).size, 1, 'one organisation, one lead: ' + saved.join(' | '))
    assert.equal(r.leads.length, 1)
  } finally { globalThis.fetch = real }
})

// A contact found by their own address on the company's site, with no role printed there: their own LinkedIn result is looked up
// once, and the role it states is kept only because the usual check accepts it.
test('a reachable contact with no printed role gets the role their own LinkedIn result states', async () => {
  const real = globalThis.fetch
  const site = 'https://brightwellhalls.fixture.test', profile = 'https://www.linkedin.com/in/jordan-fixture', saved: Array<{ person: string | null; title: string | null; email: string | null }> = [], asked: string[] = []
  const about = { url: site + '/contact', title: 'Brightwell Halls | Contact', snippet: 'Brightwell Halls hosts forty staff in Oakville.', text: 'Brightwell Halls hosts forty staff in Oakville. Contact Jordan Fixture: jordan.fixture@brightwellhalls.fixture.test' }
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input)); if (u.pathname === '/health') return Response.json(contract)
    const b = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') { asked.push(...b.queries); return Response.json(Object.fromEntries(b.queries.map((q: string) => [q, /linkedin/i.test(q) ? [{ url: profile, title: 'Jordan Fixture - Managing Partner - Brightwell Halls | LinkedIn', snippet: 'Oakville · Brightwell Halls' }] : [about]]))) }
    if (b.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({ seller_category: 'bread supplier', buyer_types: ['venues'], buyer_contacts: ['Manager'], location: 'Oakville', search_queries: ['venues Oakville'] }) })
    if (b.response_kind === 'buyer_candidates') return Response.json({ text: JSON.stringify({ candidates: [{ company: 'Brightwell Halls', evidence_url: about.url, signal: about.snippet, buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' }] }) })
    return Response.json({ text: JSON.stringify({ action: 'finish', record: { canonical_company: 'Brightwell Halls', domain: 'brightwellhalls.fixture.test', person: 'Jordan Fixture', title: null, person_source_url: about.url, email: 'jordan.fixture@brightwellhalls.fixture.test', email_source_url: about.url, evidence_url: about.url, evidence_quote: about.snippet, signal: about.snippet, why: 'Hosts staff and events.', competitive_relation: 'end_buyer', status: 'complete' } }) })
  }
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, {
      apiKey: 'fixture', readPage: async url => url === about.url ? { url, title: about.title, text: about.text, page_age: null } : null,
      onLeadVerified: l => { saved.push({ person: l.person ?? null, title: l.title ?? null, email: l.email ?? null }) } }))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    const last = saved.at(-1)!
    assert.equal(last.person, 'Jordan Fixture'); assert.equal(last.email, 'jordan.fixture@brightwellhalls.fixture.test')
    assert.equal(last.title, 'Managing Partner', 'the role their own profile states')
    assert.ok(asked.some(q => /"Jordan Fixture" "Brightwell Halls" LinkedIn/.test(q)), 'looked up once')
  } finally { globalThis.fetch = real }
})

// One place under names no spelling rule can join: the model is asked once which names are one place, and its answer is checked.
for (const mode of ['answers', 'cannot be asked'] as const) test(`one place under several names is one lead when the model says so and the names share words (the question ${mode})`, async () => {
  const real = globalThis.fetch
  const names = ['Brightwell Inn Oakville At Harbour', 'Brightwell Inn & Suites Oakville @ Harbour by Northgroup', 'Maple Hall Events']
  const pages = names.map((n, i) => ({ url: `https://site${i}.fixture.test/about`, title: n, snippet: `${n} hosts forty staff in Oakville.` }))
  const withdrawn: string[] = []; let asked = 0
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input)); if (u.pathname === '/health') return Response.json(contract)
    const b = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(b.queries.map((q: string) => [q, pages])))
    if (b.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({ seller_category: 'bread supplier', buyer_types: ['venues'], buyer_contacts: ['Manager'], location: 'Oakville', search_queries: ['venues Oakville'] }) })
    if (b.response_kind === 'buyer_candidates') { const batch = JSON.parse(b.prompt.split('EVIDENCE: ')[1]); return Response.json({ text: JSON.stringify({ candidates: batch.map((p: { title: string; url: string }) => ({ company: p.title, evidence_url: p.url, signal: p.title + ' hosts forty staff in Oakville.', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' })) }) }) }
    if (b.response_kind === 'buyer_same_places') {
      asked++
      if (mode === 'cannot be asked') return Response.json({ text: 'not json' })
      const listed = [...b.prompt.split('NAMES:\n')[1].matchAll(/^(\d+)\. (.+)$/gm)].map(m => ({ n: Number(m[1]), name: m[2] }))
      const inn = listed.filter(l => l.name.startsWith('Brightwell Inn')).map(l => l.n)
      assert.equal(listed.some(l => l.name.startsWith('Maple')), false, 'a name that shares no words with another is not asked about')
      // numbers that are not on the list are ignored
      return Response.json({ text: JSON.stringify({ groups: [inn, [inn[0], 99], [98, 'x']] }) })
    }
    const buyer = JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]), page = pages.find(p => p.url === buyer.evidence_url)!
    return Response.json({ text: JSON.stringify({ action: 'finish', record: { canonical_company: page.title, domain: null, person: null, title: null, person_source_url: null, email: null, email_source_url: null, evidence_url: page.url, evidence_quote: page.snippet, signal: page.snippet, why: 'Hosts staff and events.', competitive_relation: 'end_buyer', status: 'not_publicly_found' } }) })
  }
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, {
      apiKey: 'fixture', readPage: async url => { const p = pages.find(d => d.url === url); return p ? { url, title: p.title, text: p.title + '. ' + p.snippet, page_age: null } : null },
      onLeadWithdrawn: l => { withdrawn.push(l.company) } }))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(asked >= 1, true, 'the question was put')
    const listed = r.leads.map(l => l.company).sort()
    if (mode === 'answers') {
      assert.equal(listed.length, 2, listed.join(' | ')); assert.ok(listed.includes('Maple Hall Events'))
      assert.equal(listed.filter(n => n.startsWith('Brightwell Inn')).length, 1)
      assert.equal(withdrawn.filter(n => n.startsWith('Brightwell Inn')).length, 1, 'the other name is taken back')
    } else assert.equal(listed.length, 3, 'nothing is merged when the question cannot be asked: ' + listed.join(' | '))
  } finally { globalThis.fetch = real }
})

test('names that print the same telephone number are marked with the same letter in the same-place question, and the number is not sent', async () => {
  const mode = 'answers' as string
  const real = globalThis.fetch
  const names = ['Brightwell Inn Oakville At Harbour', 'Brightwell Inn & Suites Oakville @ Harbour by Northgroup', 'Maple Hall Events']
  const pages = names.map((n, i) => ({ url: `https://site${i}.fixture.test/about`, title: n, snippet: `${n} hosts forty staff in Oakville.`, text: `${n} hosts forty staff in Oakville. Call ${i < 2 ? '(905) 555-0142' : '905-555-0177'} to book.` }))
  let question = ''; const turned = new Set<string>()
  const withdrawn: string[] = []; let asked = 0
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input)); if (u.pathname === '/health') return Response.json(contract)
    const b = JSON.parse(String(init?.body))
    if (u.hostname === 'search.fixture.test') return Response.json(Object.fromEntries(b.queries.map((q: string) => [q, pages])))
    if (b.response_kind === 'buyer_company_plan') return Response.json({ text: JSON.stringify({ seller_category: 'bread supplier', buyer_types: ['venues'], buyer_contacts: ['Manager'], location: 'Oakville', search_queries: ['venues Oakville'] }) })
    if (b.response_kind === 'buyer_candidates') { const batch = JSON.parse(b.prompt.split('EVIDENCE: ')[1]); return Response.json({ text: JSON.stringify({ candidates: batch.map((p: { title: string; url: string }) => ({ company: p.title, evidence_url: p.url, signal: p.title + ' hosts forty staff in Oakville.', buyer_fit: true, is_competitor: false, competitive_relation: 'end_buyer' })) }) }) }
    if (b.response_kind === 'buyer_same_places') {
      asked++; question = b.prompt
      if (mode === 'cannot be asked') return Response.json({ text: 'not json' })
      const listed = [...b.prompt.split('NAMES:\n')[1].matchAll(/^(\d+)\. (.+)$/gm)].map(m => ({ n: Number(m[1]), name: m[2] }))
      const inn = listed.filter(l => l.name.startsWith('Brightwell Inn')).map(l => l.n)
      assert.equal(listed.some(l => l.name.startsWith('Maple')), false, 'a name that shares no words with another is not asked about')
      // numbers that are not on the list are ignored
      return Response.json({ text: JSON.stringify({ groups: [inn, [inn[0], 99], [98, 'x']] }) })
    }
    const buyer = JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0]), page = pages.find(p => p.url === buyer.evidence_url)!
    if (!turned.has(page.url)) { turned.add(page.url); return Response.json({ text: JSON.stringify({ action: 'read', queries: null, url: page.url, domain: null, record: null }) }) }
    return Response.json({ text: JSON.stringify({ action: 'finish', record: { canonical_company: page.title, domain: null, person: null, title: null, person_source_url: null, email: null, email_source_url: null, evidence_url: page.url, evidence_quote: page.snippet, signal: page.snippet, why: 'Hosts staff and events.', competitive_relation: 'end_buyer', status: 'not_publicly_found' } }) })
  }
  try {
    const r = await runWithoutAccountSpend('test', () => runHermesDiscovery({ query: 'bakery Oakville', offer: 'Office bakery catering' }, {
      apiKey: 'fixture', readPage: async url => { const p = pages.find(d => d.url === url); return p ? { url, title: p.title, text: p.title + '. ' + p.text, page_age: null } : null },
      onLeadWithdrawn: l => { withdrawn.push(l.company) } }))
    assert.equal(r.stop, 'end_turn', r.note ?? '')
    assert.equal(asked >= 1, true, 'the question was put')
    const lines = question.split('NAMES:\n')[1].split('\n').filter(l => l.includes('Brightwell Inn'))
    assert.equal(lines.length, 2); for (const l of lines) assert.match(l, / \[telephone A\]$/, l)
    assert.doesNotMatch(question, /555/, 'the number itself is not sent')
    const listed = r.leads.map(l => l.company).sort()
    if (mode === 'answers') {
      assert.equal(listed.length, 2, listed.join(' | ')); assert.ok(listed.includes('Maple Hall Events'))
      assert.equal(listed.filter(n => n.startsWith('Brightwell Inn')).length, 1)
      assert.equal(withdrawn.filter(n => n.startsWith('Brightwell Inn')).length, 1, 'the other name is taken back')
    } else assert.equal(listed.length, 3, 'nothing is merged when the question cannot be asked: ' + listed.join(' | '))
  } finally { globalThis.fetch = real }
})
