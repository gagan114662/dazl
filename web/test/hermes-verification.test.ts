import test from 'node:test'
process.env.DAZL_BUYER_RESEARCH_AGENT='0'
import assert from 'node:assert/strict'
import { verifyBuyerEvidence,verifyDiscoveredBuyers,evidenceExcerpt } from '../lib/search/hermes-verify.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const base:CheckedLead={company:'Lumen Properties',domain:null,signal:'Potential grounds buyer',signal_date:null,evidence_url:'https://lumen.example/news',evidence_quote:null,person:null,title:null,person_source_url:null,linkedin_url:null,email:null,email_source_url:null,confidence:'medium',why:'Property manager',proof:'unseen',proof_read_by:null,quote_on_page:false,signal_seen:false,claim_lacks:[],date_on_page:false,page_age:null,date:null,date_source:null}
const quote='Lumen Properties opens a new Oakville office on December 1, 2026.'
const pages=[{url:base.evidence_url,title:'Lumen Properties opens office',page_age:null,text:quote},{url:'https://lumen.example/team',title:'Lumen Properties team',page_age:null,text:'Lumen Properties. Avery Lane, Facilities Director. avery.lane@lumen.example'}]
const answer={domain:'lumen.example',signal:'Lumen Properties opens a new Oakville office',signal_date:'2026-12-01',evidence_url:base.evidence_url,evidence_quote:quote,person:'Avery Lane',title:'Facilities Director',person_source_url:'https://lumen.example/team',email:'avery.lane@lumen.example',email_source_url:'https://lumen.example/team',linkedin_url:null}
test('real page checks finish with dated proof and a named published own-domain contact',async()=>{
 const got=await verifyBuyerEvidence(base,pages,answer,new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.proof,'confirmed');assert.equal(got.quote_on_page,true);assert.equal(got.signal_seen,true)
 assert.equal(got.date_on_page,true);assert.equal(got.date,'2026-12-01')
 assert.equal(got.person,'Avery Lane');assert.equal(got.email,'avery.lane@lumen.example')
})
test('fabricated date, unseen quote and wrong-domain contact cannot become verified',async()=>{
 const got=await verifyBuyerEvidence(base,pages,{...answer,signal_date:'2026-12-10',evidence_quote:'Invented purchase',email:'avery@other.example',email_source_url:'https://other.example/team'},new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.signal_seen,false);assert.equal(got.date,null);assert.equal(got.email,null)
})

test('discovery verification actually reads sources and completes rather than leaving every candidate untouched',async()=>{
 let reads=0,extracts=0
 const got=await verifyDiscoveredBuyers([base],'Oakville','Grounds maintenance',{
  search:async()=>pages,
  read:async(url)=>{reads++;return pages.find(p=>p.url===url)??null},
  extract:async()=>{extracts++;return answer},now:new Date('2026-12-11T00:00:00Z')
 })
 assert.ok(reads>0,'the source reader must actually run');assert.equal(extracts,1)
 assert.equal(got[0].signal_seen,true);assert.equal(got[0].person,'Avery Lane')
})

test('one unreadable source does not discard a published contact from another readable source',async()=>{
 let extracted=0
 const got=await verifyDiscoveredBuyers([base],'Oakville','Grounds maintenance',{
  search:async()=>pages,
  read:async(url)=>url===base.evidence_url?null:pages.find(p=>p.url===url)??null,
  extract:async()=>{extracted++;return answer},now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(extracted,1);assert.equal(got[0].person,'Avery Lane');assert.equal(got[0].email,'avery.lane@lumen.example')
 assert.equal(got[0].signal_seen,false,'a missing proof page stays unverified even when contact was found')
})
test('a same-name profile at another employer is not a LinkedIn contact',async()=>{
 const got=await verifyBuyerEvidence(base,[...pages,{url:'https://www.linkedin.com/in/avery-lane',title:'Avery Lane - Other Company | LinkedIn',page_age:null,text:null}],{...answer,linkedin_url:'https://www.linkedin.com/in/avery-lane'},new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.linkedin_url,null)
})


test('a verified named buyer gets a separate observed profile lookup when no personal email is published',async()=>{
 let queries=0,extracts=0
 const profile={url:'https://www.linkedin.com/in/avery-lane',title:'Avery Lane - Lumen Properties | LinkedIn',page_age:null,text:null}
 const got=await verifyDiscoveredBuyers([base],'Oakville, Canada','Grounds maintenance',{
  search:async()=>++queries===1?pages:[profile],
  read:async(url)=>pages.find(p=>p.url===url)??null,
  extract:async()=>{extracts++;return {...answer,email:null,email_source_url:null}},now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(queries,2);assert.equal(extracts,1,'profile lookup does not repeat the paid extraction')
 assert.equal(got[0].linkedin_url,profile.url);assert.equal(got[0].signal_seen,true);assert.equal(got[0].date_on_page,true)
})


test('paid evidence extractions are serial within a run so the discovery spend ceiling sees settled prior usage',async()=>{
 let active=0,maximum=0
 await verifyDiscoveredBuyers([base,{...base,company:'Other Properties'}],'Oakville','Grounds maintenance',{
  search:async()=>pages,read:async(url)=>pages.find(p=>p.url===url)??null,
  extract:async()=>{active++;maximum=Math.max(maximum,active);await new Promise(r=>setTimeout(r,10));active--;return answer},now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(maximum,1)
})


test('a valid but incomplete first pass reads the verified own-site team page before one bounded second extraction',async()=>{
 let extracts=0;const readUrls:string[]=[]
 const got=await verifyDiscoveredBuyers([base],'Oakville, Canada','Grounds maintenance',{
  search:async()=>[pages[0]],
  read:async(url)=>{readUrls.push(url);return pages.find(p=>p.url===url)??null},
  extract:async()=>++extracts===1?{...answer,person:null,title:null,person_source_url:null,email:null,email_source_url:null}:answer,
  now:new Date('2026-12-11T00:00:00Z')
 })
 assert.ok(readUrls.includes('https://lumen.example/team'),'a proven own site must be crawled rather than relying only on search snippets')
 assert.equal(extracts,2,'only one new-evidence repair pass is allowed')
 assert.equal(got[0].person,'Avery Lane');assert.equal(got[0].email,answer.email);assert.equal(got[0].date_on_page,true)
})


test('new contact pages do not evict already read dated proof from the final verification record',async()=>{
 let extracts=0,searches=0
 const more=Array.from({length:4},(_,i)=>({url:'https://lumen.example/more/'+i,title:'Lumen Properties',page_age:null,text:null}))
 const got=await verifyDiscoveredBuyers([base],'Oakville, Canada','Grounds maintenance',{
  search:async()=>++searches===1?[pages[0]]:more,
  read:async(url)=>url===base.evidence_url?pages[0]:{...pages[1],url},
  extract:async()=>++extracts===1?{...answer,person:null,title:null,person_source_url:null,email:null,email_source_url:null}:{...answer,person_source_url:'https://lumen.example/team',email_source_url:'https://lumen.example/team'},
  now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(extracts,2);assert.equal(got[0].date_on_page,true);assert.equal(got[0].signal_seen,true)
})


test('already known contact pages cannot crowd a newly read dated news page out of a repair',async()=>{
 let extracts=0,searches=0
 const staff={...pages[1],url:'https://lumen.example/staff'}
 const prior={...pages[0],text:'Lumen Properties operates commercial properties in Oakville.'}
 const fresh={...pages[0],url:'https://lumen.example/news/new'}
 const got=await verifyDiscoveredBuyers([base],'Oakville, Canada','Grounds maintenance',{
  search:async()=>++searches===1?[prior,staff]:[fresh],
  read:async(url)=>url===base.evidence_url?prior:url===fresh.url?fresh:{...staff,url},
  extract:async(prompt)=>{
   extracts++
   const withStaff={...answer,person_source_url:staff.url,email_source_url:staff.url}
   return extracts===1?{...withStaff,signal:base.signal,signal_date:null,evidence_quote:null}:prompt.includes(quote)?{...withStaff,evidence_url:fresh.url}:{...withStaff,signal_date:null,evidence_quote:null}
  },now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(extracts,2);assert.equal(got[0].date_on_page,true);assert.equal(got[0].signal_seen,true)
})


test('a failed optional repair retains already verified contact evidence',async()=>{
 let extracts=0
 const got=await verifyDiscoveredBuyers([base],'Oakville, Canada','Grounds maintenance',{
  search:async()=>pages,
  read:async(url)=>pages.find(p=>p.url===url)??{...pages[1],url},
  extract:async()=>{if(++extracts===1)return {...answer,signal_date:null};throw new Error('model_response_invalid')},
  now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(extracts,2);assert.equal(got[0].person,'Avery Lane');assert.equal(got[0].email,answer.email)
 assert.equal(got[0].date,null,'failed follow-up must not fabricate dated proof')
})
test('verification claims the literal read announcement rather than an unsupported model inference',async()=>{
 const got=await verifyBuyerEvidence(base,pages,{...answer,signal:'Lumen Properties urgently seeks a new grounds supplier'},new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.signal,quote);assert.equal(got.signal_seen,true);assert.equal(got.date_on_page,true)
})


test('navigation cannot hide dated proof and published contacts beyond the prompt prefix',async()=>{
 const deep=pages.map(p=>({...p,text:'Navigation menu '.repeat(450)+p.text}))
 const got=await verifyDiscoveredBuyers([base],'Oakville','Grounds maintenance',{
  search:async()=>deep,read:async url=>deep.find(p=>p.url===url)??null,
  extract:async prompt=>prompt.includes(answer.email)&&prompt.includes(quote)?answer:{...answer,person:null,title:null,email:null,signal_date:null,evidence_quote:null},
  now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(got[0].person,'Avery Lane');assert.equal(got[0].email,answer.email)
 assert.equal(got[0].date_on_page,true);assert.equal(got[0].date,'2026-12-01')
})


test('profile search duplicates cannot overwrite already read proof and contact pages',async()=>{
 const team={...pages[1],text:'Lumen Properties. Avery Lane, Facilities Director. '+'Navigation menu '.repeat(450)+'Published mailbox: avery.lane@lumen.example'}
 const full=[pages[0],team]
 const got=await verifyDiscoveredBuyers([base],'Oakville','Grounds maintenance',{
  search:async()=>full,read:async url=>full.find(p=>p.url===url)??null,extract:async()=>answer,
  now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(got[0].date_on_page,true);assert.equal(got[0].email,null,'name-to-mailbox distance is checked on original source, never joined excerpts')
})


test('a successful dated-proof repair cannot erase independently verified contact facts with null fields',async()=>{
 let searches=0,extracts=0
 const prior={...pages[0],text:'Lumen Properties operates commercial properties in Oakville.'}
 const fresh={...pages[0],url:'https://lumen.example/launch'}
 const full=[prior,pages[1],fresh]
 const got=await verifyDiscoveredBuyers([base],'Oakville','Grounds maintenance',{
  search:async()=>++searches===1?[prior,pages[1]]:[fresh],
  read:async url=>full.find(p=>p.url===url)??null,
  extract:async()=>++extracts===1?{...answer,signal:prior.text,signal_date:null,evidence_quote:prior.text}:{...answer,evidence_url:fresh.url,person:null,title:null,person_source_url:null,email:null,email_source_url:null},
  now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(extracts,2);assert.equal(got[0].date_on_page,true)
 assert.equal(got[0].person,'Avery Lane');assert.equal(got[0].email,answer.email)
})


test('retained contact facts still require their original page to be present and checked',async()=>{
 const known=await verifyBuyerEvidence(base,pages,answer,new Date('2026-12-11T00:00:00Z'))
 const got=await verifyBuyerEvidence(known,[pages[0]],{...answer,person:null,title:null,person_source_url:null,email:null,email_source_url:null},new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.person,null);assert.equal(got.email,null)
 assert.equal(got.date_on_page,true)
})


test('equivalent and/ampersand title punctuation does not erase a source-checked buying-role person',async()=>{
 const team={...pages[1],text:'Lumen Properties. Avery Lane, President and CEO. avery.lane@lumen.example'}
 const got=await verifyBuyerEvidence(base,[pages[0],team],{...answer,title:'President & CEO'},new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.person,'Avery Lane');assert.equal(got.email,answer.email)
 const wrong=await verifyBuyerEvidence(base,[pages[0],{...team,text:'Lumen Properties. Avery Lane, President. avery.lane@lumen.example'}],{...answer,title:'President & CEO'},new Date('2026-12-11T00:00:00Z'))
 // Owner decision 2026-12-11: the unprinted role is still refused, but the own-name address on the company's site keeps the contact.
 assert.equal(wrong.title,null,'a missing substantive role is still not verified');assert.equal(wrong.person,'Avery Lane');assert.equal(wrong.email,answer.email)
 const shared=await verifyBuyerEvidence(base,[pages[0],{...team,text:'Lumen Properties. Avery Lane, President. info@lumen.example'}],{...answer,title:'President & CEO',email:'info@lumen.example'},new Date('2026-12-11T00:00:00Z'))
 assert.equal(shared.person,null);assert.equal(shared.email,null,'a shared inbox never makes a contact')
})


test('verification follows a discovered verified-own-site staff URL, not only guessed team paths',async()=>{
 let extracts=0;const reads:string[]=[]
 const staff={...pages[1],url:'https://lumen.example/about/staff-members/'}
 const home={...pages[0],navigation_links:[staff.url,'https://other.example/staff/']}
 const got=await verifyDiscoveredBuyers([base],'Oakville, Ontario, Canada','Grounds maintenance',{
  search:async()=>[home],read:async url=>{reads.push(url);return url===home.url?home:url===staff.url?staff:null},
  extract:async()=>++extracts===1?{...answer,person:null,title:null,person_source_url:null,email:null,email_source_url:null}:{...answer,person_source_url:staff.url,email_source_url:staff.url},
  now:new Date('2026-12-11T00:00:00Z')
 })
 assert.ok(reads.includes(staff.url),'follow the real staff navigation target')
 assert.ok(!reads.some(u=>u.includes('other.example')),'a navigation link cannot widen company scope')
 assert.equal(got[0].person,'Avery Lane');assert.equal(got[0].email,answer.email);assert.equal(got[0].date_on_page,true)
})


test('verification receives trusted as-of date, age window and jurisdiction before choosing proof',async()=>{
 let prompt=''
 await verifyDiscoveredBuyers([base],'Oakville, Ontario, Canada','Grounds maintenance',{
  search:async()=>pages,read:async url=>pages.find(p=>p.url===url)??null,
  extract:async p=>{prompt=p;return answer},now:new Date('2026-12-11T00:00:00Z')
 })
 assert.ok(prompt.includes('2026-12-11'));assert.ok(prompt.includes('365 days'))
 assert.ok(prompt.includes('Oakville, Ontario, Canada'))
})


test('published mailto addresses remain beside their named contact instead of an unrelated page footer',async()=>{
 const {htmlToText}=await import('../lib/scan/fetch-page.ts')
 const html='<div>Lumen Properties. Avery Lane, Facilities Director. <a href="mailto:avery.lane%40lumen.example?subject=Hello">Email Avery</a></div>'+'<p>Navigation and other company information</p>'.repeat(100)
 const team={...pages[1],text:htmlToText(html,true).text}
 const got=await verifyBuyerEvidence(base,[pages[0],team],answer,new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.person,'Avery Lane');assert.equal(got.email,answer.email)
 const plain=htmlToText(html,false).text
 assert.ok(!plain.includes(answer.email),'callers that did not opt into email links remain unchanged')
})


test('missing-date repair prioritizes discovered news ahead of undated service navigation',async()=>{
 let extracts=0;const reads=new Set<string>()
 const fresh={...pages[0],url:'https://lumen.example/news/new-office'}
 const generic={...pages[0],text:'Lumen Properties operates commercial properties in Oakville.',navigation_links:['https://lumen.example/events/one','https://lumen.example/events/two','https://lumen.example/projects/three',fresh.url]}
 const incomplete={...answer,signal:generic.text,signal_date:null,evidence_quote:generic.text}
 const got=await verifyDiscoveredBuyers([base],'Oakville, Ontario, Canada','Grounds maintenance',{
  search:async()=>[generic,pages[1]],read:async url=>{reads.add(url);return url===generic.url?generic:url===pages[1].url?pages[1]:url===fresh.url?fresh:url.includes('/events/')||url.includes('/projects/')?{...generic,url}:null},
  extract:async()=>++extracts===1||!reads.has(fresh.url)?incomplete:{...answer,evidence_url:fresh.url},
  now:new Date('2026-12-11T00:00:00Z')
 })
 assert.ok(reads.has(fresh.url));assert.equal(got[0].date_on_page,true);assert.equal(got[0].email,answer.email)
})


test('a source-backed trading name can verify a named buyer when a directory appends the location',async()=>{
 const labelled={...base,company:'Lumen Properties Oakville'}
 const root={url:'https://lumen.example/',title:'Lumen Properties',page_age:null,text:'Lumen Properties manages commercial buildings. Our Oakville office serves local property owners.'}
 const profile={url:'https://www.linkedin.com/in/avery-lane',title:'Avery Lane - Lumen Properties | LinkedIn',page_age:null,text:null}
 const got=await verifyBuyerEvidence(labelled,[...pages,root,profile],{...answer,email:null,email_source_url:null},new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.domain,'lumen.example');assert.equal(got.person,'Avery Lane');assert.equal(got.linkedin_url,profile.url)
 const wrong={...root,title:'Other Properties',text:'Lumen Properties serves Oakville. Other Properties is our own organisation.'}
 const held=await verifyBuyerEvidence(labelled,[...pages,wrong,profile],{...answer,email:null,email_source_url:null},new Date('2026-12-11T00:00:00Z'))
 assert.equal(held.domain,null);assert.equal(held.linkedin_url,null,'a third-party mention cannot establish an own-site alias')
})


test('profile lookup uses the homepage-verified employer name rather than a venue location suffix',async()=>{
 let searches=0
 const root={url:'https://lumen.example/',title:'Lumen Properties',page_age:null,text:'Lumen Properties manages commercial buildings. Our Oakville office serves local property owners.'}
 const profile={url:'https://www.linkedin.com/in/avery-lane',title:'Avery Lane - Lumen Properties | LinkedIn',page_age:null,text:null}
 const dated={...pages[0],text:quote.replace('Lumen Properties','Lumen Properties Oakville')}
 const full=[dated,pages[1],root]
 const got=await verifyDiscoveredBuyers([{...base,company:'Lumen Properties Oakville'}],'Oakville, Ontario, Canada','Grounds maintenance',{
  search:async queries=>++searches===1?full:queries.some(q=>q.includes('"Lumen Properties"'))?[profile]:[],
  read:async url=>full.find(p=>p.url===url)??null,extract:async()=>({...answer,signal:dated.text,evidence_quote:dated.text,email:null,email_source_url:null}),now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(got[0].linkedin_url,profile.url);assert.equal(got[0].date_on_page,true,JSON.stringify(got[0]))
})


test('qualified venue labels cannot restrict own-site discovery to an exact quoted phrase',async()=>{
 const company='Lumen Properties Oakville'
 const dated={...pages[0],text:quote.replace('Lumen Properties',company)}
 const root={url:'https://lumen.example/',title:'Lumen Properties',page_age:null,text:'Lumen Properties manages commercial buildings. Our Oakville office serves local property owners.'}
 const profile={url:'https://www.linkedin.com/in/avery-lane',title:'Avery Lane - Lumen Properties | LinkedIn',page_age:null,text:null}
 const full=[dated,pages[1],root]
 const got=await verifyDiscoveredBuyers([{...base,company}],'Oakville, Ontario, Canada','Grounds maintenance',{
  search:async queries=>queries.some(q=>q.includes('official website')&&!q.includes('"'+company+'"'))?full:queries.some(q=>q.includes('"Avery Lane"')&&q.includes('"Lumen Properties"'))?[profile]:[],
  read:async url=>full.find(p=>p.url===url)??null,
  extract:async()=>({...answer,signal:dated.text,evidence_quote:dated.text,email:null,email_source_url:null}),now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(got[0].linkedin_url,profile.url);assert.equal(got[0].date_on_page,true)
})


test('a month abbreviation inside a printed date cannot split an exact supported event quote',async()=>{
 const literal='Lumen Properties will hold its new office opening on Thursday, Sept. 10, 2026 at 1 p.m.'
 const source={...pages[0],text:literal}
 const got=await verifyBuyerEvidence(base,[source,pages[1]],{...answer,signal:literal,evidence_quote:literal,signal_date:'2026-09-10'},new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.quote_on_page,true);assert.equal(got.signal_seen,true);assert.deepEqual(got.claim_lacks,[])
 const separate='Lumen Properties announced an expansion. Another company holds an opening on Sept. 10, 2026 at 1 p.m.'
 const held=await verifyBuyerEvidence(base,[{...source,text:separate},pages[1]],{...answer,signal:separate,evidence_quote:separate,signal_date:'2026-09-10'},new Date('2026-12-11T00:00:00Z'))
 assert.equal(held.signal_seen,false,'a real full stop must still prevent combining separate companies and events')
})

test('a later contact extraction cannot erase a checked day for the unchanged exact proof',async()=>{
 const checked=await verifyBuyerEvidence(base,pages,answer,new Date('2026-12-11T00:00:00Z'))
 const again=await verifyBuyerEvidence(checked,pages,{...answer,signal_date:null},new Date('2026-12-11T00:00:00Z'))
 assert.equal(again.date_on_page,true);assert.equal(again.date,'2026-12-01')
 const changed=await verifyBuyerEvidence(checked,pages,{...answer,signal_date:null,evidence_quote:'Lumen Properties',signal:'Lumen Properties'},new Date('2026-12-11T00:00:00Z'))
 assert.equal(changed.date_on_page,false,'a different quote cannot inherit the earlier event day')
})

test('a dated buyer with a named but unreachable person follows its staff link before giving up on a work contact',async()=>{
 let extracts=0;const staff='https://lumen.example/staff-details'
 const teaser={...pages[1],text:'Lumen Properties Avery Lane, Facilities Director',navigation_links:[staff]}
 const r=await verifyDiscoveredBuyers([base],'Oakville','Grounds maintenance',{
  search:async()=>[pages[0],teaser],
  read:async u=>u===staff?{...pages[1],url:staff}:u===pages[0].url?pages[0]:u===teaser.url?teaser:null,
  extract:async()=>++extracts===1?{...answer,email:null,email_source_url:null}:{...answer,person_source_url:staff,email_source_url:staff},now:new Date('2026-12-11')
 })
 assert.equal(r[0].email,'avery.lane@lumen.example','a dated quote and a name alone are not a completed contact search')
 assert.equal(r[0].date_on_page,true);assert.equal(extracts,2)
})

test('the seventh buyer is not starved of contact-page research after six earlier repairs',async()=>{
 let extractions=0;const staff='https://lumen.example/team-details'
 const teaser={...pages[1],text:'Lumen Properties Avery Lane, Facilities Director',navigation_links:[staff]}
 const r=await verifyDiscoveredBuyers(Array.from({length:7},()=>({...base})),'Oakville','Grounds maintenance',{
  search:async()=>[pages[0],teaser],
  read:async u=>u===staff?{...pages[1],url:staff}:u===pages[0].url?pages[0]:u===teaser.url?teaser:null,
  extract:async()=>{extractions++;return extractions%2?{...answer,email:null,email_source_url:null}:{...answer,person_source_url:staff,email_source_url:staff}},now:new Date('2026-12-11')
 })
 assert.ok(r.every(l=>l.email==='avery.lane@lumen.example'),'every buyer with the same available evidence deserves a contact pass, not only the first six')
 assert.equal(extractions,14)
})


test('a published departmental mailbox cannot suppress named-person LinkedIn fallback',async()=>{
 const department={...pages[1],text:'Lumen Properties team. Avery Lane, Facilities Director. Contact communications@lumen.example.'}
 const profile={url:'https://www.linkedin.com/in/avery-lane-lumen-fixture',title:'Avery Lane - Facilities Director at Lumen Properties',page_age:null,text:null}
 let profileLookups=0
 const r=await verifyDiscoveredBuyers([base],'Oakville','Grounds maintenance',{
  search:async queries=>{if(queries.some(q=>q.includes('"Avery Lane" "Lumen Properties" LinkedIn'))){profileLookups++;return [profile]}return [pages[0],department]},
  read:async u=>u===pages[0].url?pages[0]:u===department.url?department:null,
  extract:async()=>({...answer,email:'communications@lumen.example'}),now:new Date('2026-12-11')
 })
 assert.ok(profileLookups>0,'an address the named-buyer card refuses must not stop contact research')
 assert.equal(r[0].email,null);assert.equal(r[0].linkedin_url,profile.url)
 assert.equal(r[0].date_on_page,true)
})

test('a source-verified reachable buyer may replace the previously selected unreachable executive',async()=>{
 const staff={...pages[1],text:'Lumen Properties team. Morgan Reed, Office Manager. mreed@lumen.example.'}
 const previous={...base,person:'Avery Lane',title:'Chief Executive Officer',person_source_url:pages[1].url,email:null,email_source_url:null}
 const r=await verifyBuyerEvidence(previous,[pages[0],staff],{...answer,person:'Morgan Reed',title:'Office Manager',email:'mreed@lumen.example'},new Date('2026-12-11'))
 assert.equal(r.person,'Morgan Reed');assert.equal(r.email,'mreed@lumen.example');assert.equal(r.date_on_page,true)
 const wrong=await verifyBuyerEvidence(previous,[pages[0],{...staff,text:staff.text+' Avery Lane, Chief Executive Officer. alane@lumen.example.'}],{...answer,person:'Morgan Reed',title:'Office Manager',email:'alane@lumen.example'},new Date('2026-12-11'))
 assert.equal(wrong.email,null,'a different employee address still cannot be assigned to the replacement buyer')
})

test('contact repair searches the requested buying role instead of remaining locked to an unreachable person',async()=>{
 const executive={...pages[1],text:'Lumen Properties team. Avery Lane, Facilities Director.'}
 const staff={url:'https://lumen.example/team/office',title:'Lumen Properties office team',page_age:null,text:'Lumen Properties team. Morgan Reed, Office Manager. mreed@lumen.example.'}
 const r=await verifyDiscoveredBuyers([base],'Oakville','Grounds maintenance',{
  buyerRoles:['Office Manager'],search:async queries=>queries.some(q=>q.includes('Office Manager')&&q.includes('email'))?[staff]:[pages[0],executive],
  read:async u=>u===staff.url?staff:u===pages[0].url?pages[0]:u===executive.url?executive:null,
  extract:async prompt=>prompt.includes('Morgan Reed')?{...answer,person:'Morgan Reed',title:'Office Manager',person_source_url:staff.url,email:'mreed@lumen.example',email_source_url:staff.url}:{...answer,email:null,email_source_url:null},now:new Date('2026-12-11')
 })
 assert.equal(r[0].person,'Morgan Reed');assert.equal(r[0].email,'mreed@lumen.example')
})

test('deep abbreviated event dates survive navigation and unrelated footer mailboxes',async()=>{
 const datedQuote='Lumen Properties opened its Oakville office on Nov. 20, 2026.'
 const dated={...pages[0],text:'Navigation menu '.repeat(450)+datedQuote+' Unrelated directory text '.repeat(130)+'General enquiries: footer@lumen.example'}
 const full=[dated,pages[1]]
 const expected={...answer,signal:'Lumen Properties opened its Oakville office',signal_date:'2026-11-20',evidence_quote:datedQuote}
 const got=await verifyDiscoveredBuyers([base],'Oakville','Grounds maintenance',{
  search:async()=>full,read:async url=>full.find(p=>p.url===url)??null,
  extract:async prompt=>prompt.includes(datedQuote)?expected:{...expected,signal_date:null,evidence_quote:null},
  now:new Date('2026-12-11T00:00:00Z')
 })
 assert.equal(got[0].date_on_page,true,'a literally printed event date must reach extraction even when footer email is present')
 assert.equal(got[0].date,'2026-11-20');assert.equal(got[0].email,answer.email)
})
test('deep source excerpts preserve owner and principal contact records before incidental dates',()=>{
 for(const role of ['Owner','Principal','Broker of Record','HR Lead','Events Coordinator']){
  const text='Navigation '.repeat(700)+Array.from({length:10},()=> ' May 1, 2026. '+'Other public announcements. '.repeat(40)).join('')+'Sage Patel, '+role+' at Lumen Properties. Contact the office about supplier enquiries.'
  assert.ok(evidenceExcerpt(text).includes('Sage Patel, '+role),role+' must survive source clipping')
 }
})
test('a source-confirmed competing seller is excluded rather than published as a buyer',async()=>{
 const text='Lumen Properties sells the same commercial grounds maintenance service as the seller.'
 const got=await verifyBuyerEvidence(base,[{...pages[0],text}],{...answer,competitive_relation:'same_category',primary_business_quote:text,primary_business_source_url:base.evidence_url})
 assert.equal(got.buyer_excluded,'competitor');assert.equal(got.signal_seen,false);assert.equal(got.proof,'unseen')
 const unsupported=await verifyBuyerEvidence(base,pages,{...answer,competitive_relation:'same_category',primary_business_quote:'An invented competitor statement',primary_business_source_url:base.evidence_url})
 assert.notEqual(unsupported.buyer_excluded,'competitor')
})
test('an incorrectly labelled directory entry takes the exact organization name from its own source record',async()=>{
 const record={...pages[0],title:'Lumen Properties - Oakville',text:'Organization: Lumen Properties. '+quote}
 const got=await verifyBuyerEvidence({...base,company:'Property companies in Oakville'},[record,pages[1]],{...answer,canonical_company:'Lumen Properties'})
 assert.equal(got.company,'Lumen Properties')
 const unrelated=await verifyBuyerEvidence(base,pages,{...answer,canonical_company:'Another Company'})
 assert.equal(unrelated.company,base.company)
})
// A sentence copied from the page states itself. Words such as "no", "not" or "without" in it ("weddings like no other") only make
// a PARAPHRASE uncertain; they never make the page's own sentence untrue of itself.
test('a proof sentence that is the page\'s own sentence is proof even when it contains "no" or "without"; one the page does not print is not',async()=>{
 const said='Lumen Properties has the perfect room for corporate breakfasts, seminars and weddings like no other.'
 const page={url:base.evidence_url,title:'Lumen Properties',page_age:null,text:'Welcome. '+said+' Each room has its own entrance.'}
 const record={domain:null,signal:said,signal_date:null,evidence_url:page.url,evidence_quote:said,person:null,title:null,person_source_url:null,email:null,email_source_url:null,linkedin_url:null}
 const got=await verifyBuyerEvidence(base,[page],record,new Date('2026-12-11T00:00:00Z'))
 assert.equal(got.proof,'confirmed');assert.equal(got.signal_seen,true)
 assert.equal(got.signal,said,'the lead says what the page says, in the page\'s words')
 const absent=await verifyBuyerEvidence(base,[{...page,text:'Welcome. Each room has its own entrance.'}],record,new Date('2026-12-11T00:00:00Z'))
 assert.equal(absent.signal_seen,false,'a sentence the page does not print is still not proof')
})

// #1941. An opened team page is shown to the research in a short excerpt with room for one passage after the page's top.
// It went to the first role word on the page, so "your trusted partner" in the introduction hid the owner named below it.
const teamPage=(people:string)=>'Our Team | Fixture Works Home Services Areas Reviews Book Contact '+'We fix and fit things in the area every day of the week. '.repeat(20)+
  'We are your trusted partner for every job and each property manager gets one clear price. '+'Our crew turns up on time and leaves the place tidy. '.repeat(20)+people+' '+'Call us today for a free visit and a written price. '.repeat(20)
test('a short contact excerpt shows the role printed beside a name before a role word in prose (#1941)',()=>{
  for(const people of ['Dana Ruiz President','Dana Ruiz CFP, CLU President','President Dana Ruiz','Dana Ruiz Co-Owner & Office Manager','Zoë Müller Director']){
    const page=teamPage(people),shown=evidenceExcerpt(page,1600)
    assert.ok(shown.includes(people),people)
    assert.ok(Buffer.byteLength(shown,'utf8')<=1600+40)
  }
})
test('a page that names nobody keeps the excerpt it had (#1941 control)',()=>{
  assert.ok(evidenceExcerpt(teamPage('Ask for the office.'),1600).includes('trusted partner'))
})
test('the longer excerpt the verifier reads keeps its page order (#1941 control)',()=>{
  const shown=evidenceExcerpt('Top of the page. '.repeat(130)+'We are your trusted partner here. '+'The crew is tidy. '.repeat(60)+'Every job has a manager. '+'The crew is tidy. '.repeat(60)+'Dana Ruiz President '+'Call us. '.repeat(400),4000)
  assert.ok(shown.indexOf('trusted partner')>0&&shown.indexOf('trusted partner')<shown.indexOf('Dana Ruiz President'))
})
test('an event excerpt still puts the dated event first (#1941 control)',()=>{
  const page=teamPage('Dana Ruiz President')+'Open day on June 12, 2026 at the yard.'
  assert.ok(evidenceExcerpt(page,1600,[],'event').includes('June 12, 2026'))
})

// Public role wording from https://www.berkshirehathaway.com/2025ar/202510-k.pdf
// Signatures table. Surrounding navigation and padding simulate a long directory.
test('#1941 navigation and headings do not crowd a real name and role out of the short excerpt',()=>{
  const line='Ajit Jain Director—Vice Chairman—Insurance Operations'
  for(const heading of ["Meet Our Team. President's Welcome",'Learn More. Owner resources','Meet Our Team Owner resources','Contact Us Director information']){
    const page=teamPage(line).replace('your trusted partner',heading)
    assert.ok(evidenceExcerpt(page,1600).includes(line),heading)
  }
})
