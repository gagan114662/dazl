// A lead held for review shows what its source says, never the model's own reason for proposing it. Production, Dec 2026: a
// funded-software search held two companies found on one startup listing, and both stored the classifier's sentence ("... As a
// B2B SaaS company, it is a potential buyer for outbound marketing services.") as their signal and as their quote. The page
// says neither. Made-up companies and pages; the listing's shape is the production one: it names each company only as a list
// entry, so no sentence of it can prove one, and its research ends with "proof weak".
process.env.DAZL_BUYER_FIT_CHECK='0'
process.env.DAZL_BUYER_RESEARCH_AGENT='1'
import test from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import {answerVenuesAside} from './helpers/venues-aside.ts'
import {publicDns} from './helpers/public-dns.ts'

publicDns()
answerVenuesAside()
process.env.HERMES_GATEWAY_URL='http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL='http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN='fixture-service-token-only'
const {runHermesDiscovery}=await import('../lib/search/hermes-search.ts')
const {runWithoutAccountSpend}=await import('../lib/scan/spend-cap.ts')
const {migrateAllSqlite}=await import('../lib/db/sqlite-migrations.ts')
const {streamDiscoveryLeadProgress}=await import('../lib/scan/runner.ts')
type Checked=import('../lib/discover/check.ts').CheckedLead
const contract={completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true}

const listing='https://startups.fixture.test/lists/software-startups-riverton'
const snippet='Northwind Ledger · Riverton · Series A · Invoicing software for accounting firms'
const listingPage={url:listing,title:'Top software startups in Riverton - Startup Atlas',page_age:null,
 text:'Top software startups in Riverton\nNorthwind Ledger · Riverton · Series A · Invoicing software for accounting firms\nBramble Metrics · Riverton · Seed · Analytics for retailers'}
const reason='Listed among the funded software startups in Riverton on Startup Atlas. As a B2B SaaS company, it is a potential buyer for outbound marketing services.'

async function heldLeads():Promise<Checked[]>{
 const real=globalThis.fetch,verified:Checked[]=[]
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json(contract)
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test')return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,[{url:listing,title:listingPage.title,snippet}]])))
  assert.equal(u.hostname,'hermes.fixture.test','no other network')
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'outbound marketing agency',buyer_types:['B2B software companies'],buyer_contacts:['VP Marketing'],location:'Riverton',search_queries:['funded software startups Riverton']})})
  if(b.response_kind==='buyer_candidates')return Response.json({text:JSON.stringify({candidates:['Northwind Ledger','Bramble Metrics'].map(company=>({entity:'single_organisation',company,evidence_url:listing,signal:reason,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer'}))})})
  // The research finds nothing better than the listing and says so.
  const company=/BUYER: \{"company":"([^"]+)"/.exec(String(b.prompt))?.[1]
  return Response.json({text:JSON.stringify({action:'finish',record:{status:'not_publicly_found',canonical_company:company,competitive_relation:'end_buyer',area:'in_named_place',located_in:'Riverton',domain:null,signal:null,signal_date:null,evidence_url:listing,evidence_quote:null,person:null,title:null,person_source_url:null,email:null,email_source_url:null,linkedin_url:null}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'Series A software companies in Riverton',offer:'We run outbound marketing for B2B software companies'},
   {apiKey:'fixture',readPage:async url=>url===listing?listingPage:null,onLeadVerified:l=>{verified.push(l)}}))
  assert.equal(r.stop,'end_turn',r.note??'')
 }finally{globalThis.fetch=real}
 assert.deepEqual(verified.map(l=>l.company).sort(),['Bramble Metrics','Northwind Ledger'],'the research reports both companies it could not prove')
 for(const lead of verified)assert.equal(lead.contact_research?.reason,'buyer_evidence_not_verified','the production shape: the listing names the company, no sentence passed')
 return verified
}

function stored(lead:Checked){
 const db=new Database(':memory:');migrateAllSqlite(db)
 db.prepare("INSERT INTO scan_jobs(id,user_id,business_name,industry,location,status,attempts,query) VALUES('job-a','owner-a','Software search','software','Riverton','running',1,'Series A software companies in Riverton')").run()
 streamDiscoveryLeadProgress(db,{id:'job-a',user_id:'owner-a',attempts:1,query:'Series A software companies in Riverton',icp:null,csv_domain:null} as never,lead)
 const rows=db.prepare('SELECT company,signal,evidence_excerpt,review_reason,source_url FROM leads').all() as {company:string;signal:string;evidence_excerpt:string|null;review_reason:string|null;source_url:string}[]
 db.close()
 return rows
}

const listed=await heldLeads()

test('a held lead from a listing stores the words the source printed, not the model reason it was proposed with', ()=>{
 const rows=stored(listed.find(l=>l.company==='Northwind Ledger')!)
 assert.equal(rows.length,1,'the company is kept for review, not lost')
 const [row]=rows
 assert.deepEqual([row.company,row.review_reason,row.source_url],['Northwind Ledger','source_review_required',listing])
 assert.equal(row.signal,snippet,'the signal is what the search result printed for the listing')
 assert.equal(row.evidence_excerpt,snippet,'the quote shown for review is the source’s own words')
 for(const field of [row.signal,row.evidence_excerpt])assert.doesNotMatch(field??'',/potential buyer|As a B2B SaaS company/,'the model’s reason is not stored as source text')
})

test('a second company off the same listing stores its own line of the page, never the line of the company its search result names', ()=>{
 const [row]=stored(listed.find(l=>l.company==='Bramble Metrics')!)
 assert.deepEqual([row.company,row.review_reason],['Bramble Metrics','source_review_required'])
 assert.equal(row.signal,'Bramble Metrics · Riverton · Seed · Analytics for retailers','the listing’s line for this company')
 assert.equal(row.evidence_excerpt,row.signal)
 for(const field of [row.signal,row.evidence_excerpt])assert.doesNotMatch(field??'',/Northwind|Series A|potential buyer/,'neither the other company’s words nor the model’s reason')
})

test('a held lead whose claimed quote is not on its page stores the source’s words as its quote, not the claim', ()=>{
 const lead={...listed.find(l=>l.company==='Northwind Ledger')!,evidence_quote:'Northwind Ledger is scaling its outbound sales.',quote_on_page:false}
 const [row]=stored(lead)
 assert.deepEqual([row.review_reason,row.signal,row.evidence_excerpt],['source_review_required',snippet,snippet])
})

for (const [label, indexed] of [
 ['no source words were found', undefined],
 ['the indexed words came from a different page', {url: `${listing}/archive`, text: snippet}],
] as const) {
 test(`#2681: the lead stays held without a quote when ${label}`, ()=>{
  const lead=listed.find(l=>l.indexed?.text===snippet)!
  assert.deepEqual(stored({...lead,indexed}), [{
   company:lead.company, signal:'Source text could not be confirmed.', evidence_excerpt:null,
   review_reason:'source_review_required', source_url:listing,
  }])
 })
}

test('a held lead whose quote is on its page stores that quote, not the paraphrase the page does not state', ()=>{
 const quote='Northwind Ledger opened a second office in Riverton for its sales team.'
 const lead:Checked={company:'Northwind Ledger',domain:'northwind.fixture.test',signal:'Northwind Ledger is expanding its sales team and needs more pipeline.',signal_date:null,
  evidence_url:'https://northwind.fixture.test/news',evidence_quote:quote,person:null,title:null,person_source_url:null,linkedin_url:null,email:null,email_source_url:null,confidence:'medium',why:'',
  proof:'confirmed',proof_read_by:'dazl',quote_on_page:true,signal_seen:false,claim_lacks:['needs','pipeline'],date_on_page:false,page_age:null,date:null,date_source:null,
  contact_research:{reason:'buyer_evidence_not_verified',pages_read:1,team_pages_read:0,linkedin_match:false}}
 const [row]=stored(lead)
 assert.deepEqual([row.review_reason,row.signal,row.evidence_excerpt],['source_review_required',quote,quote])
})

test('a lead the page proves keeps its own signal line', ()=>{
 const quote='Northwind Ledger opened a second office in Riverton for its sales team.'
 const lead:Checked={company:'Northwind Ledger',domain:'northwind.fixture.test',signal:'Northwind Ledger opened a second office in Riverton.',signal_date:null,
  evidence_url:'https://northwind.fixture.test/news',evidence_quote:quote,person:null,title:null,person_source_url:null,linkedin_url:null,email:null,email_source_url:null,confidence:'medium',why:'',
  proof:'confirmed',proof_read_by:'dazl',quote_on_page:true,signal_seen:true,claim_lacks:[],date_on_page:false,page_age:null,date:null,date_source:null,
  indexed:{url:'https://northwind.fixture.test/news',text:'News - Northwind Ledger'},
  contact_research:{reason:'no_verified_buying_role_person',pages_read:1,team_pages_read:0,linkedin_match:false}}
 const [row]=stored(lead)
 assert.deepEqual([row.review_reason,row.signal,row.evidence_excerpt],[null,lead.signal,quote])
})
