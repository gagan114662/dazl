// People-first search (lib/search/people-first.ts, Gagan 2026-12-14): a request that describes people is searched for those
// people first, on public profile search results, and each one's employer is then researched like any other company.
process.env.DAZL_BUYER_FIT_CHECK='0'
import test from 'node:test'
import assert from 'node:assert/strict'
import { PUBLIC_SECTOR_BUYER_POLICY } from '../lib/discover/public-sector-policy.ts'
import {answerVenuesAside} from './helpers/venues-aside.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

answerVenuesAside()
process.env.HERMES_GATEWAY_URL='http://hermes.fixture.test:8900/api/hermes/analyze'
process.env.HERMES_SEARCH_URL='http://search.fixture.test:8001'
process.env.DAZL_HERMES_GATEWAY_TOKEN='fixture-service-token-only'
process.env.DAZL_BUYER_RESEARCH_AGENT='1'
process.env.DAZL_BUYER_QUALIFY='0'
const {rolesIn,describesPeople,placesIn,peopleQueries,profileLine,holdsRole,peopleFrom,fittingPeople,personLead}=await import('../lib/search/people-first.ts')
const {runHermesDiscovery}=await import('../lib/search/hermes-search.ts')
const {runWithoutAccountSpend}=await import('../lib/scan/spend-cap.ts')

const PANCAKE_BRIEF='Founders and CEOs of small B2B companies (agencies, SaaS startups, consultancies) that sell to other businesses and do their own outbound prospecting, in the United States, United Kingdom, Canada and Europe'

test('a request that names founders, CEOs or heads of sales is about people; one that names only a kind of business is not',()=>{
 assert.deepEqual(rolesIn(PANCAKE_BRIEF),['Founder','CEO'])
 assert.deepEqual(rolesIn('co-founders and managing directors of design studios in Leeds'),['Co-Founder','Founder','Managing Director'])
 assert.deepEqual(rolesIn('heads of sales at logistics firms in Rotterdam'),['head of sales'])
 assert.equal(describesPeople(PANCAKE_BRIEF),true)
 assert.equal(describesPeople('bakery Oakville'),false)
 assert.equal(describesPeople('dental clinics in Cape Town'),false)
 process.env.DAZL_PEOPLE_FIRST='0';try{assert.equal(describesPeople(PANCAKE_BRIEF),false,'the switch turns it off')}finally{delete process.env.DAZL_PEOPLE_FIRST}
})

test('each place a location names is searched on its own, and every kind of buyer is covered before any repeats',()=>{
 assert.deepEqual(placesIn('United States, United Kingdom, Canada and Europe'),['United States','United Kingdom','Canada','Europe'])
 const q=peopleQueries(['B2B agencies','SaaS startups','consultancies'],'United States, United Kingdom, Canada and Europe',['Founder','CEO'],24)
 assert.equal(q[0],'site:linkedin.com/in ("Founder" OR "CEO") B2B agencies United States')
 assert.equal(q[1],'site:linkedin.com/in ("Founder" OR "CEO") SaaS startups United Kingdom')
 assert.equal(q[2],'site:linkedin.com/in ("Founder" OR "CEO") consultancies Canada')
 assert.equal(new Set(q).size,q.length);assert.equal(q.length,12,'three kinds in each of four places')
 assert.ok(['United States','United Kingdom','Canada','Europe'].every(p=>q.slice(0,4).some(x=>x.endsWith(p))),'the first round already reaches every place')
 assert.deepEqual(peopleQueries(['agencies'],'Leeds',[],10),[],'no role, no people search')
 assert.equal(peopleQueries(['agencies','studios'],'Leeds',['Founder'],1).length,1)
})

test('a profile line is one person, one current role and one employer, or it is not read',()=>{
 const hit=(title:string,url='https://uk.linkedin.com/in/jane-doe-123')=>profileLine({url,title,snippet:'Founder at Brightwave · Experience: Brightwave · Location: Leeds'})
 assert.deepEqual(hit('Jane Doe - Founder - Brightwave Studio | LinkedIn'),{name:'Jane Doe',title:'Founder',employer:'Brightwave Studio',url:'https://uk.linkedin.com/in/jane-doe-123',snippet:'Founder at Brightwave · Experience: Brightwave · Location: Leeds'})
 assert.equal(hit('Jane Doe – Co-Founder & CEO at Brightwave | LinkedIn')?.employer,'Brightwave')
 assert.equal(hit('Jane Doe - Former CEO - Brightwave | LinkedIn'),null,'a past role')
 assert.equal(hit('Jane Doe - Founder - Brightwave | Nordlicht'),null,'two employers')
 assert.equal(hit('Jane Doe | LinkedIn'),null,'no role')
 assert.equal(hit('Top 50 agency founders - Brightwave - list | LinkedIn'),null,'not a person')
 assert.equal(hit('Jane Doe - Founder - Brightwave','https://www.linkedin.com/company/brightwave'),null,'a company page is not a person')
 assert.equal(holdsRole('Co-Founder & Chief Executive Officer','CEO'.split(',')),true)
 assert.equal(holdsRole('Co-Founder','Founder'.split(',')),true)
 assert.equal(holdsRole('Head of Sales EMEA',['head of sales']),true)
 assert.equal(holdsRole('Sales Associate',['head of sales']),false)
 assert.equal(holdsRole('Marketing Manager',['Founder','CEO']),false)
})

test('one person per employer, roles asked for only; the answer keeps only end buyers it was asked about',()=>{
 const rows=[
  {url:'https://www.linkedin.com/in/a-one',title:'Ana One - Founder - Northwind Agency | LinkedIn',snippet:'B2B lead generation agency in Austin'},
  {url:'https://www.linkedin.com/in/b-two',title:'Ben Two - CEO - Northwind Agency | LinkedIn',snippet:''},
  {url:'https://www.linkedin.com/in/c-three',title:'Cy Three - Account Executive - Tailspin | LinkedIn',snippet:''},
  {url:'https://www.linkedin.com/in/d-four',title:'Dee Four - CEO at Tailspin Software | LinkedIn',snippet:'SaaS for logistics teams'},
 ]
 const people=peopleFrom(rows,['Founder','CEO'])
 assert.deepEqual(people.map(p=>p.name),['Ana One','Dee Four'])
 const kept=fittingPeople({candidates:[
  {company:'Northwind Agency',evidence_url:'https://www.linkedin.com/in/a-one',signal:'An agency.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer',entity:'single_organisation'},
  {company:'Tailspin Software',evidence_url:'https://www.linkedin.com/in/d-four',signal:'Sells outbound software.',buyer_fit:true,is_competitor:true,competitive_relation:'same_category',entity:'single_organisation'},
  {company:'Elsewhere',evidence_url:'https://www.linkedin.com/in/not-asked',signal:'x',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer',entity:'single_organisation'},
 ]},people)
 assert.deepEqual(kept.map(p=>p.name),['Ana One'])
 assert.deepEqual(fittingPeople(null,people),[])
 assert.deepEqual(fittingPeople({candidates:[{company:'Northwind Agency',evidence_url:'https://www.linkedin.com/in/a-one',signal:'Self-employed.',buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer',entity:'other'}]},people),[],'self-employed or anything but one organisation is not a buyer')
 const lead=personLead(kept[0])
 assert.equal(lead.company,'Northwind Agency');assert.equal(lead.person,'Ana One');assert.equal(lead.title,'Founder')
 assert.equal(lead.linkedin_url,'https://www.linkedin.com/in/a-one');assert.equal(lead.proof,'unseen','nothing is shown before the company is confirmed')
})

test('a people request searches profiles first, asks about the employers, and researches each with the person in hand',async()=>{
 const real=globalThis.fetch,searched:string[][]=[],saved:{company:string;person:string|null;linkedin_url:string|null}[]=[]
 let classifierSawProfiles=false
 const employerQuestions: string[] = []
 const profiles=Array.from({length:5},(_,i)=>({url:`https://www.linkedin.com/in/person-${i}`,title:`Pat Person${String.fromCharCode(65+i)} - Founder - Agency${i} Partners | LinkedIn`,snippet:`Agency${i} Partners is a B2B growth agency in London.`}))
 const page={url:'https://directory.fixture.test/agencies',title:'Top agencies in London',snippet:'A list of agencies.'}
 globalThis.fetch=async(input,init)=>{
  const u=new URL(String(input));if(u.pathname==='/health')return Response.json({completion_contract:'single-anthropic-v1',model:'claude-sonnet-4-6',max_tokens:4096,tool_calls:false,retries:0,structured_outputs:true,schema_max_bytes:4096,competitive_scope:'end-buyer-v1',subscription_auth:true})
  const b=JSON.parse(String(init?.body))
  if(u.hostname==='search.fixture.test'){searched.push(b.queries);return Response.json(Object.fromEntries(b.queries.map((q:string)=>[q,q.startsWith('site:linkedin.com/in')?profiles:[page]])))}
  if(b.response_kind==='buyer_company_plan')return Response.json({text:JSON.stringify({seller_category:'outbound software',buyer_types:['B2B agencies'],buyer_contacts:['Founder'],location:'London',search_queries:['B2B agencies London']})})
  if(b.response_kind==='buyer_candidates'){
   if(b.prompt.includes('\nITEMS: ')){
    const [question, rawItems] = b.prompt.split('\nITEMS: ')
    employerQuestions.push(question)
    const items = JSON.parse(rawItems) as { url: string; person_line: string }[]
    const candidates = items.map(p => ({
     company: p.person_line.split(' - ')[2], evidence_url: p.url, signal: 'A B2B growth agency.',
     buyer_fit: !p.person_line.includes('Agency4'), is_competitor: false, competitive_relation: 'end_buyer', entity: 'single_organisation',
    }))
    return Response.json({text:JSON.stringify({candidates})})
   }
   const batch=JSON.parse(b.prompt.split('EVIDENCE: ')[1]);if(batch.some((r:{url:string})=>r.url.includes('linkedin.com/in/')))classifierSawProfiles=true
   return Response.json({text:JSON.stringify({candidates:[]})})
  }
  // The company research: read the employer's own site, then finish with the person from the profile line.
  const buyer=JSON.parse(b.prompt.split('BUYER: ')[1].split('\nSOURCES READ')[0])
  const i=Number(/Agency(\d)/.exec(buyer.company)![1]),site=`https://agency${i}.fixture.test/`
  if(!b.prompt.includes(`"url":"${site}"`))return Response.json({text:JSON.stringify({action:'read',url:site})})
  const quote=`Agency${i} Partners is a B2B growth agency in London.`
  return Response.json({text:JSON.stringify({action:'finish',record:{canonical_company:buyer.company,domain:`agency${i}.fixture.test`,person:`Pat Person${String.fromCharCode(65+i)}`,title:'Founder',person_source_url:profiles[i].url,linkedin_url:profiles[i].url,email:null,email_source_url:null,evidence_url:site,evidence_quote:quote,signal:quote,signal_date:null,why:'Runs outbound for clients.',primary_business_quote:quote,primary_business_source_url:site,located_in:'London',area:'in_named_place',competitive_relation:'end_buyer',status:'complete'}})})
 }
 try{
  const r=await runWithoutAccountSpend('test',()=>runHermesDiscovery({query:'Founders of B2B agencies in London',offer:'Outbound prospecting software'},{apiKey:'fixture',readPage:async url=>{const m=/agency(\d)\.fixture\.test/.exec(url);return m?{url,title:`Agency${m[1]} Partners`,text:`Agency${m[1]} Partners is a B2B growth agency in London. Pat Person${String.fromCharCode(65+Number(m[1]))}, Founder.`,page_age:null}:null},onLeadVerified:l=>{saved.push({company:l.company,person:l.person,linkedin_url:l.linkedin_url})}}))
  assert.equal(r.stop,'end_turn',r.note??'')
  assert.ok(searched[0][0].startsWith('site:linkedin.com/in ("Founder") B2B agencies London'),'the profile search goes first: '+searched[0][0])
  assert.equal(classifierSawProfiles,false,'profile lines go to the people question, not the page classifier')
  assert.ok(employerQuestions.length > 0)
  for (const question of employerQuestions) {
   assert.equal(question.split(PUBLIC_SECTOR_BUYER_POLICY).length, 2, '#1792: send the public-sector rule once to the employer classifier')
  }
  const people=new Map(saved.map(s=>[s.company,s]))
  assert.deepEqual([...people.keys()].sort(),['Agency0 Partners','Agency1 Partners','Agency2 Partners','Agency3 Partners'],'Agency4 was not a fit and was never researched')
  for(const [,s] of people){assert.match(s.person??'',/^Pat Person[A-D]$/);assert.match(s.linkedin_url??'',/^https:\/\/www\.linkedin\.com\/in\/person-\d$/)}
 }finally{globalThis.fetch=real}
})

test('#2249 a vacancy or appointment describes the company event, not the buyer to look up', () => {
  for (const query of [
    'Companies hiring a head of operations',
    'Organisations that recently posted an office manager job',
    'Businesses that appointed a new managing partner',
    'Companies with a new CEO, COO or head of operations',
  ]) assert.deepEqual(rolesIn(query), [], query)
  assert.deepEqual(rolesIn('Founders at companies hiring a head of sales'), ['Founder'])
  assert.deepEqual(rolesIn('Companies hiring an office manager. Contact their founders.'), ['Founder'])
  assert.deepEqual(rolesIn('Businesses with new products, contact their CEOs'), ['CEO'])
  assert.deepEqual(rolesIn('New heads of sales who started in the past month'), ['head of sales'])
  assert.deepEqual(rolesIn('Newly appointed CEOs of small companies'), ['CEO'])
  assert.deepEqual(rolesIn('Founders posting that they are hiring an office manager'), ['Founder'])
})

test('#2251 preserve identity and employer when a result includes qualifications or a multipart surname', async () => {
 const {parseProfileHit}=await import('../lib/people/people-search.ts')
 const hit=(line:string)=>({url:'https://www.linkedin.com/in/fixture-profile',title:line+' | LinkedIn',snippet:'',date:null})
 for(const [label,name] of [
  ['Mira Ortiz, MBA, CPA','Mira Ortiz'],
  ['Mira Ortiz Ph.D.','Mira Ortiz'],
  ['Mira Ortiz - MSc, MPH','Mira Ortiz'],
  ['Mira van der Meer','Mira van der Meer'],
  ['Daniel de Rossi, P.Eng.','Daniel de Rossi'],
 ]) {
  const row=hit(label+' — Founder — River Arts')
  assert.equal(profileLine(row)?.name,name)
  assert.deepEqual(parseProfileHit(row,'River Arts'),{name,title:'Founder'})
  assert.equal(parseProfileHit(row,'Other Arts'),null)
  assert.equal(peopleFrom([row],['Founder']).length,1)
 }
 for(const line of [
  'Mira O., MBA - Founder at River Arts', 'Mira Ortiz, Lee Yu - CEO at River Arts',
  'Mira Ortiz, Founder - CEO at River Arts', 'Mira Ortiz, MBA - Former CEO at River Arts',
  'Mira Ortiz - Consultant - CEO - River Arts','Mira Ortiz - Founder at River Arts - Rose Arts',
 ]) {
  assert.equal(profileLine(hit(line)),null,line)
  assert.equal(parseProfileHit(hit(line),'River Arts'),null,line)
 }
})

test('#2251 a shortened result requires an exact employer and a current headline, never a history mention',async()=>{
 const {parseProfileHit}=await import('../lib/people/people-search.ts')
 const row=(snippet:string)=>({url:'https://www.linkedin.com/in/mira-ortiz',title:'Mira Ortiz - River Arts | LinkedIn',snippet,date:null})
 const line=row('Co-Founder & CEO at River Arts · Experience: River Arts · Location: Leeds')
 assert.deepEqual(parseProfileHit(line,'River Arts'),{name:'Mira Ortiz',title:'Co-Founder & CEO'})
 assert.equal(peopleFrom([line],['Founder'])[0]?.employer,'River Arts')
 assert.equal(peopleFrom([line],['CTO']).length,0)
 for(const text of [
  'CEO at River Arts Studios','Experience: CEO at River Arts','Former CEO at River Arts',
  'Assistant to CEO at River Arts','Seeking CEO at River Arts','CEO at Rose Arts · Experience: River Arts',
  'CEO at River Arts · Experience: Rose Arts','CEO at Rose Arts and founder at River Arts',
  'CEO at River Arts · Owner at Rose Arts','CEO at River Arts | Other',
 ]) {
  assert.equal(profileLine(row(text)),null,text)
  assert.equal(parseProfileHit(row(text),'River Arts'),null,text)
 }
})

test('#2251 skip duplicate, disputed or incorrectly assigned employer decisions in either order',()=>{
 const line=profileLine({url:'https://www.linkedin.com/in/mira-ortiz',title:'Mira Ortiz - CEO - River Arts'})!
 const fit={company:'River Arts',evidence_url:line.url,buyer_fit:true,is_competitor:false,competitive_relation:'end_buyer',entity:'single_organisation'}
 const rejected={...fit,buyer_fit:false,evidence_url:line.url+'?from=search'}
 assert.deepEqual(fittingPeople({candidates:[fit]},[line]),[line])
 for(const candidates of [[fit,rejected],[rejected,fit],[fit,fit],[{...fit,company:'River Arts Consulting'}]]){
  assert.deepEqual(fittingPeople({candidates},[line]),[])
 }
 assert.deepEqual(fittingPeople({candidates:[fit]},[line,{...line,employer:'Rose Arts'}]),[])
})

test('#2249 a small people search also asks for the employer’s own evidence within the same cap', async () => {
  const original = globalThis.fetch, limit = process.env.DAZL_SEARCH_QUERIES
  const signal = '"we manage our own" "field inspections" manufacturing Leeds'
  const hiring = 'careers "internal inspection team" Leeds'
  const sent: string[] = []
  const type = 'Manufacturers that do their own field inspections'
  try {
    process.env.DAZL_SEARCH_QUERIES = '3'
    globalThis.fetch = async (input, init) => {
      const u = new URL(String(input))
      if (u.pathname === '/health') return Response.json({ completion_contract: 'single-anthropic-v1', model: 'claude-sonnet-4-6', max_tokens: 4096, tool_calls: false, retries: 0, structured_outputs: true, schema_max_bytes: 4096, competitive_scope: 'end-buyer-v1', subscription_auth: true })
      if (!init?.body) return new Response(null)
      const b = JSON.parse(String(init.body))
      if (u.hostname === 'search.fixture.test') {
        sent.push(...b.queries)
        return Response.json(Object.fromEntries(b.queries.map((q: string) => [q, []])))
      }
      assert.equal(b.response_kind, 'buyer_company_plan')
      return Response.json({response:JSON.stringify({seller_category:'Auditing tools',buyer_types:[type,'Workshops','Factories'],buyer_contacts:['Owner'],location:'Leeds',search_queries:[signal,hiring]})})
    }
    await runWithoutAccountSpend('test', () => runHermesDiscovery({query:'Owners of manufacturers in Leeds that do their own field inspections',offer:'Auditing tools'},{apiKey:'fixture'}))
    assert.equal(sent.length,3)
    assert.match(sent[0],/^site:linkedin\.com\/in .*Manufacturers Leeds$/)
    assert.deepEqual(new Set(sent.slice(1)),new Set([signal,hiring]))
  } finally {
    globalThis.fetch = original
    if (limit === undefined) delete process.env.DAZL_SEARCH_QUERIES
    else process.env.DAZL_SEARCH_QUERIES = limit
  }
})

test('profiles and employer evidence share the cap without duplicates or wasted slots', async () => {
  const {combinePeopleQueries} = await import('../lib/search/people-first.ts')
  assert.deepEqual(combinePeopleQueries(['p1','p2','p3'], ['e1','e2','e3'], 4), ['p1','e1','e2','p2'])
  assert.deepEqual(combinePeopleQueries(['p1','p2'], ['p1','e2','p2','e3'], 4), ['p1','e2','p2','e3'])
  assert.deepEqual(combinePeopleQueries(['p1','p2'], [], 1), ['p1'])
  assert.deepEqual(combinePeopleQueries([], ['e1','e2'], 2), ['e1','e2'])
  assert.deepEqual(combinePeopleQueries(['p1'], ['e1'], 0), [])
  const excluded = 'Studios that do their own printing without contractors'
  assert.ok(peopleQueries([excluded], 'Leeds', ['Owner'], 1)[0].includes(excluded))
})

test('#2257 profile queries share location exclusions with company discovery',()=>{
 assert.deepEqual(placesIn('France et Allemagne sauf Autriche'),['France','Allemagne'])
 assert.deepEqual(placesIn('France & Germany except Austria and Switzerland'),['France','Germany'])
 assert.deepEqual(placesIn('Trinidad and Tobago, Canada'),['Trinidad and Tobago','Canada'])
 assert.equal(peopleQueries(['Studios'],'France and Belgium except Austria',['Owner'],5).some(q=>q.includes('Austria')),false)
})

test('#2257 a reviewed country exclusion cannot become a profile destination or a worldwide search',()=>{
 assert.deepEqual(placesIn('Belgium and Germany', 'Studios. Skip: Germany'),['Belgium'])
 assert.deepEqual(peopleQueries(['Studios'],'Germany',['Owner'],6,'Studios. Skip: Germany'),[])
})
