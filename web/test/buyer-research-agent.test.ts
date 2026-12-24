import test from 'node:test'
import assert from 'node:assert/strict'
import type {CheckedLead} from '../lib/discover/check.ts'
import {isShown} from '../lib/discover/check.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const {researchBuyer,runResearchPool}=await import('../lib/search/buyer-research-agent.ts').catch(()=>({researchBuyer:undefined,runResearchPool:undefined}))
const {MAX_SEARCHES,MAX_SEARCHES_NAMED,PROOF_TURNS}=await import('../lib/search/buyer-research-agent.ts')
const url='https://buyer.example/team'
const quote='Buyer Offices operates an Oakville office for forty staff.'
const page={url,title:'Buyer Offices team',page_age:null,text:'Buyer Offices. Dana Ruiz, Office Manager. dana.ruiz@buyer.example. '+quote}
const seed={company:'Buyer Offices',domain:null,person:null,title:null,email:null,signal:quote,why:quote,evidence_url:url,proof:'listed',confidence:'medium'} as CheckedLead
const record={company:'Buyer Offices',domain:'buyer.example',person:'Dana Ruiz',title:'Office Manager',person_source_url:url,email:'dana.ruiz@buyer.example',email_source_url:url,evidence_url:url,evidence_quote:quote,signal:quote,why:quote,competitive_relation:'end_buyer',status:'complete'}
test('agent follows a discovered team link and repairs invalid evidence before publishing',async()=>{
 assert.equal(typeof researchBuyer,'function','the company needs a real tool-using research loop')
 let turns=0,searches=0,reads=0;const emitted:CheckedLead[]=[]
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>{searches++;return [{url,title:'Buyer Offices team',text:null,page_age:null}]},
  read:async u=>{reads++;return u===url?page:null},mx:async()=>true,
  ask:async prompt=>{
   turns++
   if(turns===1)return {action:'search',queries:['Buyer Offices Oakville office manager email']}
   if(turns===2)return {action:'read',url}
   if(turns===3)return {action:'finish',record:{...record,evidence_quote:'Invented words not on the page'}}
   assert.match(prompt,/copied (?:exactly|character for character)|word for word/i,'a failed proof check must feed back to the agent')
   return {action:'finish',record}
  },publish:lead=>{emitted.push(lead)}
 })
 assert.ok(searches>0&&reads>0);assert.equal(turns,4)
 assert.equal(result.email,record.email);assert.equal(result.proof,'confirmed');assert.equal(emitted.length,1)
})
test('eight company agents can finish independently and save before a blocked sibling',async()=>{
 assert.equal(typeof runResearchPool,'function')
 let active=0,peak=0;let release!:()=>void;const blocked=new Promise<void>(r=>{release=r});const done:number[]=[]
 const pool=runResearchPool!(Array.from({length:12},(_,i)=>i),8,async i=>{active++;peak=Math.max(peak,active);if(i===0)await blocked;await new Promise(r=>setTimeout(r,2));done.push(i);active--})
 await new Promise(r=>setTimeout(r,30))
 try{assert.equal(peak,8);assert.ok(done.length>0);assert.ok(!done.includes(0))}finally{release();await pool}
 assert.equal(new Set(done).size,12)
})
test('MX-positive guessed addresses never become verified emails',async()=>{
 assert.equal(typeof researchBuyer,'function')
 let calls=0
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office catering',roles:['Office Manager']},{search:async()=>[],read:async()=>page,mx:async()=>true,publish:()=>{},ask:async()=>++calls===1?{action:'mx',domain:'buyer.example'}:{action:'finish',record:{...record,email:'dana.guessed@buyer.example',status:'not_publicly_found'}}})
 assert.equal(result.email,null)
})

test('a repeated tool request is answered from memory, and a LinkedIn search-result match still becomes the saved contact',async()=>{
 const profile='https://www.linkedin.com/in/dana-ruiz'
 const about={url,title:'Buyer Offices',page_age:null,text:'Buyer Offices. '+quote}
 let turns=0,profileReads=0;const prompts:string[]=[];const emitted:CheckedLead[]=[]
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[{url:profile,title:'Dana Ruiz - Office Manager - Buyer Offices | LinkedIn',search_title:'Dana Ruiz - Office Manager - Buyer Offices | LinkedIn',search_snippet:'Office Manager · Experience: Buyer Offices · Location: Oakville',text:null,page_age:null}],
  read:async u=>{if(u===profile){profileReads++;return null}return u===url?about:null},mx:async()=>true,
  ask:async prompt=>{
   prompts.push(prompt);turns++
   if(turns===1)return {action:'search',queries:['Buyer Offices Oakville office manager LinkedIn']}
   if(turns<=4)return {action:'read',url:profile}
   return {action:'finish',record:{...record,email:null,email_source_url:null,person_source_url:profile,linkedin_url:profile,status:'complete'}}
  },publish:lead=>{emitted.push(lead)}
 })
 assert.equal(profileReads,1,'an unreadable page is not fetched again')
 assert.match(prompts[3],/ALREADY DONE/);assert.ok(prompts[3].includes(profile),'the agent is told what it already tried')
 assert.match(prompts[4],/already|repeat/i,'a repeat gets feedback instead of ending the research')
 assert.equal(result.person,'Dana Ruiz');assert.equal(result.linkedin_url,profile);assert.equal(result.email,null)
 assert.equal(result.contact_research?.reason,'linkedin_only_no_verified_work_email');assert.equal(emitted.length,1)
})
test('an agent that only repeats itself is given one forced finish and then ends honestly',async()=>{
 let turns=0,sawFinal=false
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office catering',roles:['Office Manager']},{search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:()=>{},
  ask:async prompt=>{turns++;sawFinal ||= /FINISH NOW/.test(prompt);return {action:'search',queries:['same query']}}})
 assert.ok(sawFinal,'the agent is asked to finish with what it has before research ends')
 assert.ok(turns<=8,'a stuck agent cannot loop forever');assert.equal(result.contact_research?.reason,'no_new_public_evidence')
})


test('a verified contact whose evidence quote fails gets a targeted repair turn even when the agent says nothing more can be found',async()=>{
 let turns=0;const prompts:string[]=[]
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office catering',roles:['Office Manager']},{search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:()=>{},
  ask:async prompt=>{prompts.push(prompt);return ++turns===1?{action:'finish',record:{...record,evidence_quote:'Words that are not on the page at all, anywhere.',status:'not_publicly_found'}}:{action:'finish',record}}})
 assert.equal(turns,2);assert.match(prompts[1],/contact is verified/i)
 assert.equal(result.proof,'confirmed');assert.equal(result.email,record.email);assert.equal(result.contact_research?.reason,'verified_work_email')
})

test('a later weaker answer cannot erase a contact the checks already accepted',async()=>{
 let turns=0;const emitted:CheckedLead[]=[]
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office catering',roles:['Office Manager']},{search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:l=>{emitted.push(l)},
  ask:async()=>++turns===1?{action:'finish',record:{...record,evidence_quote:'Words that are not on the page at all, anywhere.'}}:{action:'finish',record:{...record,person:'Somebody Unlisted',email:null,email_source_url:null,evidence_quote:'Still not on the page, sadly, at all.',status:'not_publicly_found'}}})
 assert.equal(result.person,'Dana Ruiz');assert.equal(result.email,record.email);assert.equal(emitted[0].person,'Dana Ruiz')
})

test('a refused finish says exactly what to fix: an unread person page, an unread company site, a guessed email',async()=>{
 const elsewhere='https://directory.example/buyer-offices'
 let turns=0;const prompts:string[]=[]
 await researchBuyer!({...seed,evidence_url:'https://news.example/story'},{location:'Oakville',offer:'Office catering',roles:['Office Manager']},{search:async()=>[],read:async u=>u==='https://news.example/story'?{url:u,title:'News',page_age:null,text:'Buyer Offices opened in Oakville. '+quote}:null,mx:async()=>true,publish:()=>{},
  ask:async prompt=>{prompts.push(prompt);return ++turns===1?{action:'finish',record:{...record,evidence_url:'https://news.example/story',person_source_url:elsewhere,email_source_url:elsewhere}}:{action:'finish',record:{...record,person:null,title:null,email:null,status:'not_publicly_found'}}}})
 const fb=prompts[1].split('LAST TOOL/VALIDATION RESULT: ')[1]
 assert.ok(fb.includes(elsewhere)&&/has not been read/i.test(fb),'names the page that must be opened')
 assert.match(fb,/buyer\.example/);assert.match(fb,/own website/i)
 assert.match(fb,/email.*(printed|null)/i,'a guessed email must be dropped, not retried')
})

test('two refused finishes end the research with the best accepted record instead of twenty more attempts',async()=>{
 let turns=0,sawFinal=false
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office catering',roles:['Office Manager']},{search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:()=>{},
  ask:async prompt=>{turns++;sawFinal ||= /FINISH NOW/.test(prompt);return {action:'finish',record:{...record,title:'Invented Title '+turns,email:null,email_source_url:null}}}})
 assert.ok(sawFinal);assert.ok(turns<=4,'got '+turns);assert.equal(result.person,null,'an invented title is never accepted')
})
test('a LinkedIn result that does not match is quoted back so the role can be copied from it; a role only worded differently is read from the result',async()=>{
 const profile='https://www.linkedin.com/in/dana-ruiz'
 const run=async(headline:string)=>{let turns=0;const prompts:string[]=[]
  const lead=await researchBuyer!(seed,{location:'Oakville',offer:'Office catering',roles:['Office Manager']},{search:async()=>[{url:profile,title:headline,search_title:headline,text:null,page_age:null}],read:async u=>u===url?{...page,text:'Buyer Offices. '+quote}:null,mx:async()=>true,publish:()=>{},
   ask:async prompt=>{prompts.push(prompt);turns++;return turns===1?{action:'search',queries:['Dana Ruiz Buyer Offices']}:turns===2?{action:'finish',record:{...record,title:'Office Manager / Owner',email:null,email_source_url:null,person_source_url:profile,linkedin_url:profile}}:{action:'finish',record:{...record,person:null,title:null,email:null,status:'not_publicly_found'}}}})
  return {lead,prompts}}
 // another employer in the result: refused, and the result is quoted back
 const other=await run('Dana Ruiz - Office Manager - Other Firm | LinkedIn')
 const fb=other.prompts[2].split('LAST TOOL/VALIDATION RESULT: ')[1]
 assert.ok(fb.includes('Dana Ruiz - Office Manager - Other Firm | LinkedIn'));assert.match(fb,/word for word/)
 // this employer, the role worded with an addition: the role the result prints is the one kept, with no further turn
 const same=await run('Dana Ruiz - Office Manager - Buyer Offices | LinkedIn')
 assert.equal(same.prompts.length,2);assert.equal(same.lead.person,'Dana Ruiz');assert.equal(same.lead.title,'Office Manager');assert.equal(same.lead.linkedin_url,profile)
})

test('an own-name email on the company site with no printed role finishes as contact found, role not confirmed',async()=>{
 const bare={url,title:'Buyer Offices',page_age:null,text:'Buyer Offices. '+quote+' dana.ruiz@buyer.example'}
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office catering',roles:['Office Manager']},{search:async()=>[],read:async u=>u===url?bare:null,mx:async()=>true,publish:()=>{},
  ask:async()=>({action:'finish',record:{...record,title:null}})})
 assert.equal(result.person,'Dana Ruiz');assert.equal(result.title,null);assert.equal(result.email,'dana.ruiz@buyer.example')
 assert.equal(result.contact_research?.reason,'own_name_email_role_unconfirmed')
})

test('a company gets three searches of at most two queries each; the next one is refused and it must read or finish',async()=>{
 const sent:string[][]=[];let turns=0,told=''
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async q=>{sent.push(q);return []},read:async u=>u===url?page:null,mx:async()=>true,
  ask:async prompt=>{
   turns++
   if(turns<=MAX_SEARCHES+1)return {action:'search',queries:['q'+turns+'a','q'+turns+'b','q'+turns+'c']}
   told=prompt;return {action:'finish',record}
  },publish:()=>{}
 })
 // a company with nothing proven yet has PROOF_TURNS turns, so that many searches at most; never more than MAX_SEARCHES
 assert.deepEqual(sent,Array.from({length:Math.min(MAX_SEARCHES,PROOF_TURNS)},(_,i)=>['q'+(i+1)+'a','q'+(i+1)+'b']),'the allowed searches, two queries each, reach the search service')
 if(MAX_SEARCHES<PROOF_TURNS)assert.match(told,/search limit/i,'the agent is told why the next search did not run')
 assert.equal(result.email,record.email,'the limit never costs a contact the pages already support')
})
test('a LinkedIn profile cited without the country host or language suffix its search result carried is the same profile, and is accepted',async()=>{
 const about={url,title:'Buyer Offices',page_age:null,text:'Buyer Offices. '+quote}
 for(const [found,cited] of [
  ['https://ca.linkedin.com/in/dana-ruiz-09464212/fr','https://ca.linkedin.com/in/dana-ruiz-09464212'],
  ['https://ca.linkedin.com/in/dana-ruiz-09464212','https://www.linkedin.com/in/dana-ruiz-09464212/'],
  ['https://www.linkedin.com/in/dana-ruiz-09464212?trk=public_profile','https://linkedin.com/in/dana-ruiz-09464212'],
 ]){
  let turns=0
  const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
   search:async()=>[{url:found,title:'Dana Ruiz - Office Manager - Buyer Offices | LinkedIn',search_title:'Dana Ruiz - Office Manager - Buyer Offices | LinkedIn',search_snippet:'Office Manager · Experience: Buyer Offices · Location: Oakville',text:null,page_age:null}],
   read:async u=>u===url?about:null,mx:async()=>true,
   ask:async()=>++turns===1?{action:'search',queries:['Buyer Offices Oakville office manager LinkedIn']}:{action:'finish',record:{...record,email:null,email_source_url:null,person_source_url:cited,linkedin_url:cited,status:'complete'}},
   publish:()=>{}
  })
  assert.equal(result.person,'Dana Ruiz',found+' cited as '+cited);assert.equal(result.contact_research?.reason,'linkedin_only_no_verified_work_email')
  assert.equal(result.linkedin_url,found,'the address saved is the one the search actually returned')
  assert.ok(turns<=2,'accepted on the first finish, not after repair turns')
 }
})
test('an address the search never returned is never saved: the contact rests only on the profile that was actually seen',async()=>{
 const about={url,title:'Buyer Offices',page_age:null,text:'Buyer Offices. '+quote}
 for(const cited of ['https://www.linkedin.com/in/dana-ruiz-99999999','https://www.linkedin.com/in/dana','https://buyer.example/people/dana-ruiz']){
  let turns=0
  const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
   search:async()=>[{url:'https://ca.linkedin.com/in/dana-ruiz-09464212/fr',title:'Dana Ruiz - Office Manager - Buyer Offices | LinkedIn',search_title:'Dana Ruiz - Office Manager - Buyer Offices | LinkedIn',search_snippet:'Office Manager · Experience: Buyer Offices',text:null,page_age:null}],
   read:async u=>u===url?about:null,mx:async()=>true,
   ask:async()=>++turns===1?{action:'search',queries:['Buyer Offices Oakville office manager LinkedIn']}:{action:'finish',record:{...record,email:null,email_source_url:null,person_source_url:cited,linkedin_url:cited,status:turns>2?'not_publicly_found':'complete'}},
   publish:()=>{}
  })
  assert.notEqual(result.linkedin_url,cited,cited);assert.notEqual(result.person_source_url,cited,cited)
  assert.ok(result.linkedin_url===null||result.linkedin_url==='https://ca.linkedin.com/in/dana-ruiz-09464212/fr',String(result.linkedin_url))
 }
})
test('page addresses are compared by the page they name; a different page never matches',async()=>{
 const {pageIdentity,seenUrl}=await import('../lib/search/seen-url.ts')
 const same=(a:string,b:string)=>assert.equal(pageIdentity(a),pageIdentity(b),a+' vs '+b)
 same('https://www.buyer.example/team/','http://buyer.example/team#staff')
 same('https://ca.linkedin.com/in/Dana-Ruiz-09464212/fr','https://www.linkedin.com/in/dana-ruiz-09464212?trk=x')
 for(const [a,b] of [['https://buyer.example/team','https://buyer.example/about'],['https://buyer.example/p?id=1','https://buyer.example/p?id=2'],['https://www.linkedin.com/in/dana-ruiz-09464212','https://www.linkedin.com/in/dana-ruiz'],['https://www.linkedin.com/in/dana-ruiz','https://www.linkedin.com/company/dana-ruiz'],['https://buyer.example/team','https://other.example/team']])
  assert.notEqual(pageIdentity(a),pageIdentity(b),a+' vs '+b)
 const pages=new Map([['https://buyer.example/team/',{text:null}],['http://buyer.example/team',{text:'read'}]])
 assert.equal(seenUrl(pages,'https://www.buyer.example/team'),'http://buyer.example/team','the copy that was read wins')
 assert.equal(seenUrl(pages,'https://buyer.example/unseen'),'https://buyer.example/unseen','an unseen address stays unseen')
 assert.equal(seenUrl(pages,null),null);assert.equal(seenUrl(pages,'javascript:alert(1)'),'javascript:alert(1)')
})
// The first lead used to appear only when a company's whole contact research had finished (minutes). A company whose own page
// proves it is shown as soon as that page is read; the contact is added to the same lead when the research ends.
const earlyDeps=(asks:unknown[],log:string[],over:object={})=>({
 search:async()=>[{url,title:'Buyer Offices team',text:null,page_age:null}],read:async(u:string)=>u===url?page:null,mx:async()=>true,
 ask:async()=>{log.push('ask');return asks.shift()},publish:(l:CheckedLead)=>{log.push('publish:'+(l.person??'-'))},withdraw:(l:CheckedLead)=>{log.push('withdraw:'+l.company)},...over})
test('a company proven by its own page is published before any research turn, then again with its contact',async()=>{
 const log:string[]=[]
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},earlyDeps([{action:'finish',record}],log))
 assert.deepEqual(log,['publish:-','ask','publish:Dana Ruiz'],'shown first without a contact, then with it; never withdrawn')
 assert.equal(result.email,record.email)
})
test('an early lead the research then rules out is withdrawn; one it cannot improve stays as found',async()=>{
 const competitor:string[]=[]
 await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},earlyDeps([{action:'finish',record:{...record,competitive_relation:'same_category',primary_business_source_url:url,primary_business_quote:quote}}],competitor))
 assert.equal(competitor[0],'publish:-');assert.ok(competitor.includes('withdraw:Buyer Offices'),'a competitor is taken back: '+JSON.stringify(competitor))
 const notBuyer:string[]=[]
 await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},earlyDeps([{action:'finish',record:{...record,competitive_relation:'referral_partner'}}],notBuyer))
 assert.ok(notBuyer.includes('withdraw:Buyer Offices'),'not an end buyer: taken back')
 const noContact:string[]=[]
 const kept=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},earlyDeps([{action:'finish',record:{...record,person:null,title:null,person_source_url:null,email:null,email_source_url:null,status:'not_publicly_found'}}],noContact))
 assert.ok(!noContact.some(x=>x.startsWith('withdraw')),'no contact found is not a reason to take the company back')
 assert.equal(kept.proof,'confirmed')
})
test('nothing is published early when the page was not read, does not name the company, or no withdraw is wired',async()=>{
 for(const over of [{read:async()=>null},{read:async(u:string)=>u===url?{...page,title:'Team',text:'Dana Ruiz, Office Manager. Our Oakville office has forty staff and a kitchen.'}:null}]){
  const log:string[]=[]
  await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},earlyDeps([{action:'finish',record:{...record,status:'not_publicly_found'}},{action:'finish',record:{...record,status:'not_publicly_found'}},{action:'finish',record:{...record,status:'not_publicly_found'}}],log,over))
  assert.notEqual(log[0],'publish:-',JSON.stringify(log))
 }
 const log:string[]=[]
 await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},earlyDeps([{action:'finish',record}],log,{withdraw:undefined}))
 assert.deepEqual(log,['ask','publish:Dana Ruiz'],'without a way to take a lead back, nothing is shown before it is checked')
})
test('an organisation the research says is not an end buyer is never published, even with a verified contact',async()=>{
 const emitted:CheckedLead[]=[]
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,
  ask:async()=>({action:'finish',record:{...record,competitive_relation:'referral_partner'}}),publish:lead=>{emitted.push(lead)}})
 assert.notEqual(result.proof,'confirmed');assert.equal(result.contact_research?.reason,'buyer_fit_not_established')
 assert.ok(emitted.every(l=>l.proof!=='confirmed'),'nothing saveable was published')
})
test('an organisation the research places outside the area the seller serves is not a lead, and the agent is told how to say so',async()=>{
 const emitted:CheckedLead[]=[];let prompt=''
 const result=await researchBuyer!(seed,{location:'Oakville, Ontario, Canada',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,
  ask:async p=>{prompt=p;return {action:'finish',record:{...record,competitive_relation:'outside_area'}}},publish:lead=>{emitted.push(lead)}})
 assert.equal(result.contact_research?.reason,'outside_service_area');assert.notEqual(result.proof,'confirmed')
 assert.ok(emitted.every(l=>l.proof!=='confirmed'),'nothing saveable was published')
 assert.match(prompt,/outside_area/);assert.match(prompt,/Oakville, Ontario, Canada/)
 // Owner decision 2026-12-12: the place is taken as typed. A town is the town, not its neighbours or a similarly named region.
 assert.match(prompt,/taken as typed/);assert.match(prompt,/a neighbouring town, in another town of the same county or region, in a region with a similar name, in another province, state or country/);assert.match(prompt,/When the place typed is a region, county, province or state, every town inside it is inside/)
 // A staff-size range in the offer is judged on the whole organisation.
 assert.match(prompt,/judge the whole organisation, not its local branch/)
 assert.match(prompt,/same country is not enough/i);assert.match(prompt,/whole country, anywhere in that country is inside/i);assert.match(prompt,/not a place at all[^.]*nothing is outside/i)
})
// A person verified on the company's own page with no published email often has a public LinkedIn profile the agent never
// searched for. Before giving up, one search for that exact person at that exact company is made, and only a result that names
// the person, their role and this employer is accepted (the same check as any LinkedIn result).
const noRoute={...record,email:null,email_source_url:null,status:'not_publicly_found'}
const noMailPage={...page,text:'Buyer Offices. Dana Ruiz, Office Manager. '+quote}
const profile=(title:string)=>({url:'https://ca.linkedin.com/in/dana-ruiz-09464212',title,search_title:title,search_snippet:'Office Manager at Buyer Offices · Oakville',text:null,page_age:null})
const routeRun=async(results:unknown[],rec:object=noRoute,shown:typeof page=noMailPage)=>{
 const asked:string[][]=[]
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async q=>{asked.push(q);return results as never},read:async u=>u===url?shown:null,mx:async()=>true,
  ask:async()=>({action:'finish',record:rec}),publish:()=>{}})
 return {result,asked}
}
test('a checked person keeps their uniquely published work address even if the answer omits it',async()=>{
 const {result,asked}=await routeRun([],noRoute,page)
 assert.equal(result.person,record.person)
 assert.equal(result.title,record.title)
 assert.equal(result.email,record.email)
 assert.equal(result.email_source_url,url)
 assert.equal(result.contact_research?.reason,'verified_work_email')
 assert.equal(asked.length,0,'a page already read needs no extra search')
})

test('rendering cannot move a distant press address beside the final staff member',async()=>{
 const {htmlToText}=await import('../lib/scan/fetch-page.ts')
 const gap=`<p>${quote} ${'Unrelated content. '.repeat(21)}</p>`
 for(const source of [record.email,`<a href="mailto:${record.email}">Email</a>`]){
  const html=`<p>Press inquiries only: ${source}</p>${gap}<p>Dana Ruiz, Office Manager.</p>`
  const rendered=htmlToText(html,true).text
  assert.ok(rendered.includes(record.email),'the address is still present in its own section')
  for(const text of [htmlToText(html,false).text,rendered]){
   const {result}=await routeRun([],noRoute,{...page,text})
   assert.equal(result.person,record.person)
   assert.equal(result.email,null)
   assert.equal(result.email_source_url,null)
   assert.notEqual(result.contact_research?.reason,'verified_work_email')
  }
 }
})

test('one target of a group mail link is not a directly attributed work address',async()=>{
 const {htmlToText}=await import('../lib/scan/fetch-page.ts')
 const text=htmlToText(`<p>${quote}</p><p>Dana Ruiz, Office Manager. <a href="mailto:${record.email},press@buyer.example">Email</a></p>`,true).text
 const {result}=await routeRun([],noRoute,{...page,text})
 assert.equal(result.person,record.person)
 assert.equal(result.email,null)
 assert.equal(result.email_source_url,null)
})

test('an inline work address or email link directly following the checked role remains recoverable',async()=>{
 const {htmlToText}=await import('../lib/scan/fetch-page.ts')
 for(const source of [record.email,`<a href="mailto:dana.ruiz%40buyer.example?subject=Hello">Email</a>`]){
  const text=htmlToText(`<p>${quote}</p><p>Dana Ruiz, Office Manager. ${source}</p>`,true).text
  const {result}=await routeRun([],noRoute,{...page,text})
  assert.equal(result.person,record.person)
  assert.equal(result.email,record.email)
  assert.equal(result.email_source_url,url)
  assert.equal(result.contact_research?.reason,'verified_work_email')
 }
})

test('a teammate with the same first name cannot donate their mailbox to the buyer',async()=>{
 const team={...page,text:`Buyer Offices. Dana Ruiz, Office Manager. Dana Lee, Accountant. Email Dana Lee at dana@buyer.example. ${quote}`}
 const {result}=await routeRun([],noRoute,team)
 assert.equal(result.person,record.person)
 assert.equal(result.email,null)
 assert.equal(result.email_source_url,null)
 assert.notEqual(result.contact_research?.reason,'verified_work_email')
})

test('an email list on another employer page is not printed evidence of a person',async()=>{
 const {verifyBuyerEvidence}=await import('../lib/search/hermes-verify.ts')
 const extra={...page,url:'https://buyer.example/contact',text:'dana.ruiz@buyer.example | dana@buyer.example'}
 const result=await verifyBuyerEvidence(seed,[noMailPage,extra],noRoute,undefined,{narrowQuote:true,recoverPrintedMailbox:true})
 assert.equal(result.person,record.person)
 assert.equal(result.email,null)
 assert.equal(result.email_source_url,null)
 assert.notEqual(result.contact_research?.reason,'verified_work_email')
})

for(const [kind,body] of [
 ['first name alone','Dana Ruiz, Office Manager. dana@buyer.example'],
 ['initial and surname','Dana Ruiz, Office Manager. druiz@buyer.example'],
 ['other named recipient','Dana Ruiz, Office Manager. Email Dana Lee at dana.ruiz@buyer.example'],
 ['unrelated section','Dana Ruiz, Office Manager. Press inquiries: dana.ruiz@buyer.example'],
 ['conflicting address before the first full match','Dana Ruiz, Office Manager. dana.ruiz@buyer.example or dana@buyer.example'],
 ['longer employer suffix','Dana Ruiz, Office Manager. dana.ruiz@buyer.example2'],
] as const)test(`omitted address needs an explicit full name and unambiguous work address: ${kind}`,async()=>{
 const {result}=await routeRun([],noRoute,{...page,text:`Buyer Offices. ${body}. ${quote}`})
 assert.equal(result.person,record.person)
 assert.equal(result.email,null)
 assert.equal(result.email_source_url,null)
 assert.notEqual(result.contact_research?.reason,'verified_work_email')
})

test('a separate employer directory can supply one directly attributed mailbox',async()=>{
 const {verifyBuyerEvidence}=await import('../lib/search/hermes-verify.ts')
 const extra={...page,url:'https://buyer.example/contact',text:'Dana Ruiz | Email: DANA.RUIZ@buyer.example; Emma Lee | emma.lee@buyer.example'}
 const result=await verifyBuyerEvidence(seed,[noMailPage,extra],noRoute,undefined,{narrowQuote:true,recoverPrintedMailbox:true})
 assert.equal(result.person,record.person)
 assert.equal(result.email,record.email)
 assert.equal(result.email_source_url,extra.url)
 for(const host of ['staff.buyer.example','buyer.example.other.com','notbuyer.example']){
  const directory={...extra,url:'https://'+host+'/team'}
  const checked=await verifyBuyerEvidence(seed,[noMailPage,directory],noRoute,undefined,{narrowQuote:true,recoverPrintedMailbox:true})
  const employer=host==='staff.buyer.example'
  assert.equal(checked.email,employer?record.email:null,host)
  assert.equal(checked.email_source_url,employer?directory.url:null,host)
 }
})

test('printed recovery rejects ambiguity, unrelated mailboxes and snippet-only evidence',async()=>{
 for(const body of ['dana@buyer.example dana.ruiz@buyer.example','morgan@buyer.example',
  'dana.ruiz@elsewhere.example','dana.ruiz+press@buyer.example','sales@buyer.example','dana.ruiz@buyer.example.other.com']){
  const {result}=await routeRun([],noRoute,{...noMailPage,text:noMailPage.text+' '+body})
  assert.equal(result.email,null,body)
 }
 const {result}=await routeRun([{url:'https://buyer.example/dana',title:'Dana Ruiz',text:null,search_snippet:page.text}])
 assert.equal(result.email,null)
})

test('a verified person with no route gets one search for their own LinkedIn profile, accepted only when it names them at this company',async()=>{
 const hit=await routeRun([profile('Dana Ruiz - Office Manager - Buyer Offices | LinkedIn')])
 assert.equal(hit.asked.length,1);assert.match(hit.asked[0][0],/Dana Ruiz/);assert.match(hit.asked[0][0],/Buyer Offices/);assert.match(hit.asked[0][0],/linkedin/i)
 assert.equal(hit.result.linkedin_url,'https://ca.linkedin.com/in/dana-ruiz-09464212');assert.equal(hit.result.person,'Dana Ruiz')
 assert.equal(hit.result.contact_research?.reason,'linkedin_only_no_verified_work_email')
 const other=await routeRun([{...profile('Dana Ruiz - Office Manager - Other Company | LinkedIn'),search_snippet:'Office Manager at Other Company · Toronto'}])
 assert.equal(other.result.linkedin_url,null);assert.equal(other.result.person,'Dana Ruiz');assert.equal(other.result.contact_research?.reason,'no_verified_email_or_linkedin')
 const none=await routeRun([]);assert.equal(none.asked.length,1,'asked once, never again');assert.equal(none.result.linkedin_url,null)
})
test('no extra search when the contact already has a route, or when no person was verified',async()=>{
 assert.equal((await routeRun([],record,page)).asked.length,0,'a verified email needs nothing more')
 assert.equal((await routeRun([],{...noRoute,person:null,title:null,person_source_url:null})).asked.length,0,'nobody to look for')
})
test('a person the pages could not verify still gets the one LinkedIn search, and is accepted only on a profile naming them at this company',async()=>{
 const bare={...page,text:'Buyer Offices. '+quote}
 const hit=await routeRun([profile('Dana Ruiz - Office Manager - Buyer Offices | LinkedIn')],noRoute,bare)
 assert.equal(hit.asked.length,1,'one search, for the named person');assert.match(hit.asked[0].join(' '),/site:linkedin\.com\/in "Dana Ruiz"/)
 assert.equal(hit.result.person,'Dana Ruiz');assert.equal(hit.result.linkedin_url,'https://ca.linkedin.com/in/dana-ruiz-09464212')
 assert.equal(hit.result.contact_research?.reason,'linkedin_only_no_verified_work_email')
 const other=await routeRun([{...profile('Dana Ruiz - Office Manager - Other Company | LinkedIn'),search_snippet:'Office Manager at Other Company · Toronto'}],noRoute,bare)
 assert.equal(other.result.person,null,'a profile at another employer verifies nobody');assert.equal(other.result.linkedin_url??null,null)
 assert.equal(other.result.proof,'confirmed','the company itself stays shown')
})
// The people who buy are named on a company's own team, staff, about or contact page far more often than on the page that
// first mentioned the company. Those pages of the company's own site are opened before the first research turn.
test('the company\'s own team and contact pages are opened before the first turn, so the agent starts with the people on them',async()=>{
 const home='https://buyer.example/',team='https://buyer.example/our-team',contact='https://buyer.example/contact-us'
 const opened:string[]=[];let first=''
 const result=await researchBuyer!({...seed,evidence_url:home},{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[],mx:async()=>true,publish:()=>{},
  read:async u=>{opened.push(u)
   if(u===home)return {url:home,title:'Buyer Offices',page_age:null,text:'Buyer Offices. '+quote,navigation_links:[team,contact,'https://buyer.example/blog/news','https://elsewhere.example/team','https://buyer.example/careers']}
   if(u===team)return {url:team,title:'Our team',page_age:null,text:'Buyer Offices team. Dana Ruiz, Office Manager. dana.ruiz@buyer.example.'}
   if(u===contact)return {url:contact,title:'Contact',page_age:null,text:'Contact Buyer Offices at 1 King Street, Oakville.'}
   return null},
  ask:async prompt=>{first||=prompt;return {action:'finish',record:{...record,person_source_url:team,email_source_url:team,evidence_url:home}}}})
 assert.deepEqual(opened.slice(0,1),[home]);assert.ok(opened.includes(team)&&opened.includes(contact),'team and contact pages opened: '+JSON.stringify(opened))
 assert.ok(!opened.includes('https://elsewhere.example/team'),'never another site\'s page');assert.ok(!opened.includes('https://buyer.example/blog/news'),'only pages about people or contact')
 assert.match(first,/Dana Ruiz, Office Manager/,'the first turn already sees the team page');assert.equal(result.email,'dana.ruiz@buyer.example')
})
// The same for a company whose website is not in English (2026-12-15): a Kraków or Porto company's team and contact pages are
// /zespol and /kontakt, /equipa and /contactos. Until then only English paths were opened and the owner named there was never seen.
test('a company website in another language has its team and contact pages opened before the first turn too',async()=>{
 const home='https://buyer.example/',team='https://buyer.example/pl/nasz-zespol',contact='https://buyer.example/kontakt',about='https://buyer.example/o-nas'
 const opened:string[]=[];let first=''
 await researchBuyer!({...seed,evidence_url:home},{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[],mx:async()=>true,publish:()=>{},
  read:async u=>{opened.push(u)
   if(u===home)return {url:home,title:'Buyer Offices',page_age:null,text:'Buyer Offices. '+quote,navigation_links:[about,contact,team,'https://buyer.example/oferta','https://buyer.example/aktualnosci']}
   if(u===team)return {url:team,title:'Nasz zespół',page_age:null,text:'Buyer Offices. Dana Ruiz, Office Manager. dana.ruiz@buyer.example.'}
   return {url:u,title:'x',page_age:null,text:'Buyer Offices page.'}},
  ask:async prompt=>{first||=prompt;return {action:'finish',record:{...record,person_source_url:team,email_source_url:team,evidence_url:home}}}})
 assert.deepEqual(opened.slice(0,4),[home,team,contact,about],'team first, then contact, then about: '+JSON.stringify(opened))
 assert.ok(!opened.includes('https://buyer.example/oferta')&&!opened.includes('https://buyer.example/aktualnosci'),'only people and contact pages')
 assert.match(first,/Dana Ruiz, Office Manager/,'the first turn already sees the team page')
})
test('team pages are not fetched from a directory or social page that merely mentions the company, and at most three are opened',async()=>{
 const dir='https://directory.example/listing/buyer-offices';const opened:string[]=[]
 await researchBuyer!({...seed,evidence_url:dir},{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[],mx:async()=>true,publish:()=>{},
  read:async u=>{opened.push(u);return u===dir?{url:dir,title:'Top offices in Oakville',page_age:null,text:'Buyer Offices and forty other offices. '+quote,navigation_links:['https://directory.example/about','https://directory.example/contact','https://directory.example/team']}:null},
  ask:async()=>({action:'finish',record:{...noRoute,person:null,title:null,person_source_url:null,evidence_url:dir}})})
 assert.deepEqual(opened,[dir,'https://buyer.example/'],'the directory\'s own team, about and contact pages are never opened; only the front page of the website the record names for the company, once')
 const many:string[]=[]
 await researchBuyer!({...seed,evidence_url:'https://buyer.example/'},{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[],mx:async()=>true,publish:()=>{},
  read:async u=>{many.push(u);return u==='https://buyer.example/'?{url:u,title:'Buyer Offices',page_age:null,text:'Buyer Offices. '+quote,navigation_links:['/team','/staff','/about','/people','/leadership','/contact'].map(p=>'https://buyer.example'+p)}:{url:u,title:'x',page_age:null,text:'Buyer Offices page.'}},
  ask:async()=>({action:'finish',record:{...noRoute,person:null,title:null,person_source_url:null,evidence_url:'https://buyer.example/'}})})
 assert.equal(many.length,4,'the proof page and three more: '+JSON.stringify(many))
})
test('once a decision-maker is named and verified the company gets five searches to find their route; without one it stays three',async()=>{
 const sent:string[][]=[];let turns=0,told=''
 await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async q=>{sent.push(q);return []},read:async u=>u===url?page:null,mx:async()=>true,
  ask:async prompt=>{
   turns++
   if(turns===1)return {action:'finish',record:{...record,email:null,email_source_url:null}}
   if(turns<=MAX_SEARCHES_NAMED+2)return {action:'search',queries:['dana ruiz linkedin '+turns]}
   told=prompt;return {action:'finish',record:{...record,email:null,email_source_url:null,status:'not_publicly_found'}}
  },publish:()=>{}
 })
 assert.equal(sent.filter(q=>q[0].startsWith('dana ruiz linkedin')).length,MAX_SEARCHES_NAMED,'the named allowance of the agent\'s own searches ran: '+JSON.stringify(sent))
 assert.match(told,new RegExp('search limit reached for this company \\('+MAX_SEARCHES_NAMED+' searches\\)','i'))
})
// A company shown early already has a proof sentence that passed the check. When the research then fails only because the
// sentence it proposed does not hold, the lead keeps its early proof and gains whatever contact the research verified. A company
// the research rules out (a competitor, out of area, not a fit) is still taken back.
test('research that ends without a proof sentence of its own keeps the early proof and the verified contact; a ruled-out company is still withdrawn',async()=>{
 const withdrawn:string[]=[],published:CheckedLead[]=[]
 const run=(rec:object)=>researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:l=>{published.push(l)},withdraw:l=>{withdrawn.push(l.company)},
  ask:async()=>({action:'finish',record:rec})})
 const kept=await run({...record,evidence_quote:'A sentence this page does not print anywhere at all.',signal:'A sentence this page does not print anywhere at all.'})
 assert.equal(kept.proof,'confirmed');assert.ok(isShown(kept),'the early proof stands');assert.deepEqual(withdrawn,[])
 assert.equal(kept.person,'Dana Ruiz');assert.equal(kept.email,'dana.ruiz@buyer.example')
 assert.equal(kept.contact_research?.reason,'verified_work_email')
 assert.ok(page.text!.includes(kept.evidence_quote!),'and its sentence is one the page prints')
 const out=await run({...record,competitive_relation:'same_category'})
 assert.equal(out.proof==='confirmed'&&isShown(out),false);assert.deepEqual(withdrawn,['Buyer Offices'])
})
test('a proposed person who does not pass is explained once before the research ends with nobody; the corrected record is then accepted',async()=>{
 let turns=0,told=''
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:()=>{},
  ask:async prompt=>{turns++
   if(turns===1)return {action:'finish',record:{...record,title:'Chief Catering Officer',email:null,email_source_url:null,status:'not_publicly_found'}}
   told=prompt;return {action:'finish',record:{...record,status:'complete'}}}})
 assert.equal(turns,2,'one more turn was given');assert.match(told,/title must be printed within a few words of the name|Copy the title exactly/)
 assert.equal(result.person,'Dana Ruiz');assert.equal(result.title,'Office Manager')
 let again=0
 const none=await researchBuyer!(seed,{location:'Oakville',offer:'Office bakery catering',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:()=>{},
  ask:async()=>{again++;return {action:'finish',record:{...record,title:'Chief Catering Officer',email:null,email_source_url:null,status:'not_publicly_found'}}}})
 assert.equal(again,2,'only once: the second identical answer ends it');assert.equal(none.person,null)
})
test('a record that places the organisation elsewhere than the place typed is out of area even when it calls it an end buyer',async()=>{
 const publish:string[]=[]
 const result=await researchBuyer!(seed,{location:'Hamilton, Ontario, Canada',offer:'Managed IT',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:l=>{publish.push(l.company)},
  ask:async()=>({action:'finish',record:{...record,located_in:'Burlington',area:'elsewhere',competitive_relation:'end_buyer',status:'complete'}})})
 assert.equal(result.contact_research?.reason,'outside_service_area');assert.notEqual(result.proof,'confirmed')
 const inside=await researchBuyer!(seed,{location:'Hamilton, Ontario, Canada',offer:'Managed IT',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:()=>{},
  ask:async()=>({action:'finish',record:{...record,located_in:'Hamilton',area:'in_named_place',competitive_relation:'end_buyer',status:'complete'}})})
 assert.notEqual(inside.contact_research?.reason,'outside_service_area')
})
test('an organisation with its office elsewhere is in the area only when its proof sentence names a site in the place searched',async()=>{
 const run=(quote:string,located:string)=>researchBuyer!(seed,{location:'Hamilton, Ontario, Canada',offer:'Managed IT',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:()=>{},
  ask:async()=>({action:'finish',record:{...record,evidence_quote:quote,located_in:located,area:'in_named_place',competitive_relation:'end_buyer',status:'complete'}})})
 const noSite=await run(record.evidence_quote,'Burlington')
 assert.equal(noSite.contact_research?.reason,'outside_service_area','an out-of-town office and a proof that names no site in the place')
 const mod=await import('../lib/search/buyer-research-agent.ts')
 assert.equal(mod.officeElsewhere('Burlington, Ontario','Hamilton, Ontario, Canada'),true)
 assert.equal(mod.officeElsewhere('Hamilton','Hamilton, Ontario, Canada'),false)
 assert.equal(mod.officeElsewhere(null,'Hamilton, Ontario, Canada'),false)
 assert.equal(mod.namesPlace('We manage the towers at 20 Fixture Street, Hamilton.','Hamilton, Ontario, Canada'),true)
 assert.equal(mod.namesPlace('We manage towers across the region.','Hamilton, Ontario, Canada'),false)
 assert.equal(mod.namesPlace('Offices in New Hamiltonia.','Hamilton, Ontario, Canada'),false)
 const src=(await import('node:fs')).readFileSync(new URL('../lib/search/buyer-research-agent.ts',import.meta.url),'utf8')
 assert.match(src,/names a site inside the SELLER location that it owns, manages or operates[^`]*A head office elsewhere with no such named site stays outside_area/)
})
test('an organisation the record places elsewhere is kept when its own page names a site of its own in the place searched, and only then',async()=>{
 const asked:string[]=[]
 const run=(location:string,site:unknown,relation='end_buyer')=>researchBuyer!(seed,{location,offer:'Managed IT',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:()=>{},
  fitCheck:async(p:string)=>{ if(!/Does ORGANISATION itself work inside PLACE/.test(p))return {action:'finish',record:{competitive_relation:'end_buyer',located_in:null,area:'not_stated',primary_business_quote:null}}; asked.push(p);return {action:'finish',record:site} },
  ask:async()=>({action:'finish',record:{...record,located_in:'Burlington',area:'elsewhere',competitive_relation:relation,status:'complete'}})})
 const kept=await run('Oakville, Ontario, Canada',{area:'in_named_place',primary_business_quote:quote})
 assert.notEqual(kept.contact_research?.reason,'outside_service_area','its page prints a site of its own in the place')
 assert.equal(asked.length>=1,true);assert.match(asked[0],/"PASSAGES|PASSAGES: \[/);assert.match(asked[0],/a whole province, state or country never counts/)
 const alsoKept=await run('Oakville, Ontario, Canada',{area:'in_named_place',primary_business_quote:quote},'outside_area')
 assert.notEqual(alsoKept.contact_research?.reason,'outside_service_area')
 const invented=await run('Oakville, Ontario, Canada',{area:'in_named_place',primary_business_quote:'Buyer Offices owns the Oakville tower at 9 Fixture Road.'})
 assert.equal(invented.contact_research?.reason,'outside_service_area','a sentence the page does not print proves nothing')
 const noPlace=await run('Oakville, Ontario, Canada',{area:'in_named_place',primary_business_quote:'Buyer Offices. Dana Ruiz, Office Manager.'})
 assert.equal(noPlace.contact_research?.reason,'outside_service_area','the sentence must name the place')
 const said=await run('Oakville, Ontario, Canada',{area:'elsewhere',primary_business_quote:null})
 assert.equal(said.contact_research?.reason,'outside_service_area')
 asked.length=0
 const other=await run('Hamilton, Ontario, Canada',{area:'in_named_place',primary_business_quote:quote})
 assert.equal(other.contact_research?.reason,'outside_service_area','a sentence about another town says nothing of the place searched')
})

test('an organisation that says it covers the area around the place searched is in the area; a province or a country is not an area',async()=>{
 const text='Buyer Offices. Dana Ruiz, Office Manager. Buyer Offices manages commercial buildings across Fixture Region and Greater Fixtureton. We serve clients throughout Ontario.'
 const served={url,title:'Buyer Offices',page_age:null,text}
 const run=(site:unknown)=>researchBuyer!(seed,{location:'Smalltown, Ontario, Canada',offer:'Managed IT',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?served:null,mx:async()=>true,publish:()=>{},
  fitCheck:async(p:string)=>/Does ORGANISATION itself work inside PLACE/.test(p)?{action:'finish',record:site}:{action:'finish',record:{competitive_relation:'end_buyer',located_in:null,area:'not_stated',primary_business_quote:null}},
  ask:async()=>({action:'finish',record:{...record,located_in:'Burlington',area:'elsewhere',competitive_relation:'end_buyer',status:'complete'}})})
 const sentence='Buyer Offices manages commercial buildings across Fixture Region and Greater Fixtureton.'
 const covers=await run({area:'in_named_place',located_in:'Fixture Region',primary_business_quote:sentence})
 assert.notEqual(covers.contact_research?.reason,'outside_service_area','its own page says it works across the region around the place')
 const unnamed=await run({area:'in_named_place',located_in:null,primary_business_quote:sentence})
 assert.equal(unnamed.contact_research?.reason,'outside_service_area','no area is given: the sentence would have to name the place')
 const absent=await run({area:'in_named_place',located_in:'Halfway County',primary_business_quote:sentence})
 assert.equal(absent.contact_research?.reason,'outside_service_area','the area must be printed in the sentence')
 const province=await run({area:'in_named_place',located_in:'Ontario',primary_business_quote:'We serve clients throughout Ontario.'})
 assert.equal(province.contact_research?.reason,'outside_service_area','the province of the search is not an area around the place')
 const invented=await run({area:'in_named_place',located_in:'Fixture Region',primary_business_quote:'Buyer Offices maintains every property in Fixture Region.'})
 assert.equal(invented.contact_research?.reason,'outside_service_area','a sentence the page does not print proves nothing')
})

test('a reachable contact whose role no page and no profile printed gets one look at what the public web prints beside their name',async()=>{
 const own={url,title:'Buyer Offices team',page_age:null,text:'Buyer Offices. Dana Ruiz. dana.ruiz@buyer.example. '+quote}
 const news='https://news.example/buyer-offices-award'
 const article={url:news,title:'Buyer Offices wins award',page_age:null as string|null,text:'Local news. Buyer Offices won the service award on Friday. Dana Ruiz, Office Manager at Buyer Offices, accepted it. Sam Other, Director at Another Firm, presented it.'}
 const asked:string[]=[];let roleSearches=0
 const run=(answer:unknown,found=true)=>researchBuyer!(seed,{location:'Oakville',offer:'Managed IT',roles:['Office Manager']},{
  search:async qs=>{if(qs.some(q=>q==='"Dana Ruiz" "Buyer Offices"')){roleSearches++;return found?[{url:news,title:'Buyer Offices wins award',text:null,page_age:null,search_title:'Buyer Offices wins award',search_snippet:'Dana Ruiz, Office Manager at Buyer Offices, accepted it.'}]:[]}return []},
  read:async u=>u===url?own:u===news?article:null,mx:async()=>true,publish:()=>{},
  fitCheck:async(p:string)=>{if(/current job title/.test(p)){asked.push(p);return {action:'finish',record:answer}}return {action:'finish',record:{competitive_relation:'end_buyer',located_in:null,area:'not_stated',primary_business_quote:null}}},
  ask:async()=>({action:'finish',record:{...record,title:null,status:'complete'}})})
 const before=await run(null,false)
 assert.equal(before.person,'Dana Ruiz');assert.equal(before.title??null,null,'nothing found: the role stays unconfirmed')
 assert.equal(roleSearches,1,'one search, once')
 const got=await run({title:'Office Manager',person_source_url:news})
 assert.equal(got.title,'Office Manager','the page prints the role beside the name and the company')
 assert.match(asked[0],/Dana Ruiz/);assert.doesNotMatch(asked[0],/Local news\./,'only the sentences around the name are sent')
 const guessed=await run({title:'Chief Executive Officer',person_source_url:news})
 assert.equal(guessed.title??null,null,'a role the page does not print beside the name is not taken')
 const others=await run({title:'Director',person_source_url:news})
 assert.equal(others.title??null,null,'another person\'s role on the same page is not taken')
})

test('research that cannot say what an organisation mainly does keeps it when the first look at its page already settled it as a buyer',async()=>{
 const run=(first:string|null,last:string)=>researchBuyer!(seed,{location:'Oakville',offer:'Managed IT',roles:['Office Manager']},{
  search:async()=>[],read:async u=>u===url?page:null,mx:async()=>true,publish:()=>{},initialEvidence:[page],
  ...(first?{fitCheck:async()=>({action:'finish',record:{competitive_relation:first,located_in:null,area:'not_stated',primary_business_quote:null}})}:{}),
  ask:async()=>({action:'finish',record:{...record,competitive_relation:last}})})
 assert.notEqual((await run('end_buyer','unknown')).contact_research?.reason,'buyer_fit_not_established','settled as a buyer on the first look')
 assert.equal((await run('unknown','unknown')).contact_research?.reason,'buyer_fit_not_established','never settled')
 assert.equal((await run(null,'unknown')).contact_research?.reason,'buyer_fit_not_established','no first look was had')
 assert.equal((await run('end_buyer','same_category')).contact_research?.reason,'buyer_fit_not_established','a rival found by the research is still refused')
})

// #1719: a small seller's leads were chain stores and national brands whose head office buys for them. Research is told such an
// organisation is not a buyer; the first look at the page it was found on judges only rivals and place, so it must not bring it back.
test('a chain outlet whose head office buys the offer stays refused when the first look at its page called it a buyer (#1719)',async()=>{
 const outlet='Buyer Offices is one of 140 stores in a national chain. Flyers, advertising and store promotions for every location are planned by our head office.'
 const store={...page,text:page.text+' '+outlet}
 // A model that follows its brief: the word the research prompt gives an organisation that would not itself choose and pay for the offer.
 const refuseWord=(prompt:string)=>/Use (\w+) when this organisation would not itself choose and pay for the offer/.exec(prompt)?.[1]
 const run=(where:{located_in:string|null;area:string},siteSays:string|null)=>researchBuyer!(seed,{location:'Oakville',offer:'Local marketing and flyer design for small businesses',roles:['Owner']},{
   search:async()=>[],read:async u=>u===url?store:null,mx:async()=>true,publish:()=>{},initialEvidence:[store],
   fitCheck:async prompt=>/^Decide two things/.test(prompt)
    ? {action:'finish',record:{competitive_relation:'end_buyer',located_in:null,area:'not_stated',primary_business_quote:null}}
    : {action:'finish',record:{area:siteSays?'in_named_place':'elsewhere',located_in:siteSays?'Oakville':null,primary_business_quote:siteSays}},
   ask:async prompt=>{const word=refuseWord(prompt);assert.ok(word,'the research prompt names a word for an organisation that does not itself buy')
    assert.equal(/far larger than the range \([^)]*\) or a stated staff count outside the range is (\w+)/.exec(prompt)?.[1],word,'one far larger than a staff-size range the offer states gets the same answer')
    // Placed elsewhere, the brief says outside_area unless each sentence about place lets the word it names win over that.
    const placeSentences=[/elsewhere (?:always )?means competitive_relation outside_area(?: unless it is (\w+))?/,/A head office elsewhere with no such named site stays outside_area(?: unless it is (\w+))?/,/Decide this before anything else in a finish(?: except (\w+))?:/]
    const yieldsTo=placeSentences.map(sentence=>{const said=sentence.exec(prompt);assert.ok(said,`the research prompt still says ${sentence.source.slice(0,40)}`);return said[1]})
    return {action:'finish',record:{...record,...where,competitive_relation:where.area==='elsewhere'&&yieldsTo.some(w=>w!==word)?'outside_area':word}}}})
 const here=await run({located_in:'Oakville',area:'in_named_place'},null)
 assert.equal(here.contact_research?.reason,'buyer_fit_not_established');assert.notEqual(here.proof,'confirmed')
 // Head office in another town, its own page naming a store in the town searched: that settles the area, never whether it buys.
 const away=await run({located_in:'Toronto',area:'elsewhere'},quote)
 assert.equal(away.contact_research?.reason,'outside_service_area');assert.notEqual(away.proof,'confirmed')
})

// #1719: the first search a new account is offered writes the buyer's size into the request ("Offices, 1-10 employees, <town>"),
// not into the offer, so a range the request states must rule out an organisation far larger than it, as one in the offer does.
test('an organisation outside a staff-size range the request states is refused, as for one the offer states (#1719)',async()=>{
 const {SKIP_LABEL}=await import('../lib/scan/brief-parts.ts')
 const own='Buyer Offices runs an Oakville office.'
 // A model that follows its brief: it compares the staff count the page states with each range that the research prompt's
 // sentence about size names a part of SELLER for, leaving out what that prompt says is not a staff-size range.
 const run=(offer:string,brief:string,staff:string)=>{
  const sized={...page,text:'Buyer Offices. Dana Ruiz, Office Manager. dana.ruiz@buyer.example. '+own+' Buyer Offices has '+staff+' staff.'}
  return researchBuyer!(seed,{location:'Oakville',offer,roles:['Office Manager'],brief},{
   search:async()=>[],read:async u=>u===url?sized:null,mx:async()=>true,publish:()=>{},
   ask:async prompt=>{
    const said=/When the ([\w ]+?) states a staff-size range, judge the whole organisation/.exec(prompt);assert.ok(said,'the research prompt says when a staff-size range is judged')
    const word=/a stated staff count outside the range is (\w+)/.exec(prompt)?.[1];assert.ok(word,'the research prompt names the word for an organisation outside the range')
    const seller=JSON.parse(/\nSELLER: (.*)\n/.exec(prompt)![1]) as Record<string,unknown>
    const count=Number(/has ([\d,]+) staff/.exec(prompt.split('SOURCES READ OR OBSERVED: ')[1].split('\n')[0])?.[1].replace(/,/g,''))
    assert.ok(count>0,'the page read states its staff count')
    const hiringIsNotSize=/How many people it is hiring[^.]* is not a staff-size range/.test(prompt)
    const skipped=/neither is a size the brief gives after "([^"]+)"/.exec(prompt)?.[1]
    const ranges=said[1].split(/ or |, /).map(part=>String(seller[part.replace(/^the /,'')]??'')).map(text=>skipped?text.split(skipped)[0]:text)
     .flatMap(text=>[...text.matchAll(/(?:(\w+)[\s,]+)?\b(\d+)-(\d+) (?:employees|staff)\b/g)].filter(m=>!(hiringIsNotSize&&m[1]==='hiring')))
    const outside=ranges.some(m=>count<Number(m[2])||count>Number(m[3]))
    return {action:'finish',record:{...record,evidence_quote:own,signal:own,why:own,competitive_relation:outside?word:'end_buyer'}}
   }})
 }
 const offered=await run('Office bakery catering for offices of 1-10 employees','Offices in Oakville','4,000')
 assert.equal(offered.contact_research?.reason,'buyer_fit_not_established','far larger than a range the offer states');assert.notEqual(offered.proof,'confirmed')
 const requested=await run('Office bakery catering','Offices, 1-10 employees, Oakville','4,000')
 assert.equal(requested.contact_research?.reason,'buyer_fit_not_established','far larger than a range the request states');assert.notEqual(requested.proof,'confirmed')
 assert.equal((await run('Office bakery catering','Offices, 1-10 employees, Oakville','6')).proof,'confirmed','inside the range the request states')
 assert.equal((await run('Office bakery catering','Offices in Oakville','4,000')).proof,'confirmed','no range stated: nothing excludes it for size')
 // How many people it is hiring is the event asked for, not the size of the organisation.
 assert.equal((await run('Office bakery catering','Offices hiring 5-10 staff in Oakville','4,000')).proof,'confirmed','a hiring count is not a range')
 // A size the request says to skip is not the size it asks for.
 assert.equal((await run('Office bakery catering','Offices in Oakville. '+SKIP_LABEL+'offices with 500-1000 employees','6')).proof,'confirmed','a size to skip is not a range')
})

test('the website of an organisation found on a directory is picked from search results only when its address is made of the organisation\'s own name words',async()=>{
 const {ownWebsiteAmong}=await import('../lib/search/buyer-research-agent.ts')
 const pick=(company:string,urls:string[])=>ownWebsiteAmong(company,'Smalltown',urls)
 assert.equal(pick('Smalltown Conference Center',['https://directory.example/smalltown-conference-center','https://www.smalltownconference.com/about']),'smalltownconference.com')
 assert.equal(pick('Fixture Legacy Banquet & Convention Centre',['https://fixturelegacy.com/index.php/about-us/']),'fixturelegacy.com')
 assert.equal(pick('Century 21 Dreams Inc.',['https://www.century21dreams.ca/']),'century21dreams.ca')
 assert.equal(pick('Fixture Hall',['https://www.fixturehallrentalsdirect.com/']),null,'an address with other words in it is someone else')
 assert.equal(pick('Smalltown Hall',['https://smalltown.example/hall']),null,'the town alone is not the organisation')
 assert.equal(pick('Fixture Banquet Hall',['https://fixture.venues.example/']),null,'a name on someone else\'s website')
 assert.equal(pick('Fixture Banquet Hall',[]),null)
})

test('a directory-found buyer with nobody named has its own website searched for once, opened (through the slower reader when the direct read is refused) and its people page read',async()=>{
 const listing='https://directory.example/venues',site='https://brightwellhalls.com/',team='https://brightwellhalls.com/team'
 const q='Brightwell Halls hosts forty staff in Oakville.'
 const listed={url:listing,title:'Venues',page_age:null,text:'Venues in Oakville. '+q}
 const home={url:site,title:'Brightwell Halls',page_age:null,text:'Brightwell Halls. '+q,navigation_links:[team]}
 const people={url:team,title:'Team | Brightwell Halls',page_age:null,text:'Brightwell Halls team. Dana Ruiz, Office Manager. dana.ruiz@brightwellhalls.com'}
 const bare={company:'Brightwell Halls',domain:null,person:null,title:null,email:null,signal:q,why:q,evidence_url:listing,proof:'listed',confidence:'medium'} as CheckedLead
 const base={company:'Brightwell Halls',domain:null,person:null,title:null,person_source_url:null,email:null,email_source_url:null,evidence_url:listing,evidence_quote:q,signal:q,why:q,competitive_relation:'end_buyer',status:'complete'}
 let siteSearches=0,hard=0,turns=0
 const got=await researchBuyer!(bare,{location:'Oakville, Ontario',offer:'Managed IT',roles:['Office Manager']},{
  search:async qs=>{if(qs.includes('"Brightwell Halls" Oakville')){siteSearches++;return [{url:'https://directory.example/brightwell',title:'Brightwell Halls',text:null,page_age:null},{url:site,title:'Brightwell Halls',text:null,page_age:null}]}return []},
  read:async u=>u===listing?listed:u===team?people:null,
  readHard:async u=>{hard++;return u===site?home:null},
  mx:async()=>true,publish:()=>{},
  ask:async()=>{turns++;return {action:'finish',record:turns===1?base:{...base,domain:'brightwellhalls.com',person:'Dana Ruiz',title:'Office Manager',person_source_url:team,email:'dana.ruiz@brightwellhalls.com',email_source_url:team}}}})
 assert.equal(siteSearches,1,'one search for its website')
 assert.equal(hard>=1,true,'the front page the direct read refused is read the slower way')
 assert.equal(got.person,'Dana Ruiz');assert.equal(got.email,'dana.ruiz@brightwellhalls.com')
})

test('on a chain\'s website the local office\'s own page is the search result of that website whose title names the office and the town',async()=>{
 const {localPageAmong}=await import('../lib/search/buyer-research-agent.ts')
 const r=(url:string,search_title:string,search_snippet='')=>({url,search_title,search_snippet})
 const pick=(results:ReturnType<typeof r>[])=>localPageAmong('Brandstay Inn & Suites Smalltown','Smalltown','brandstay.example',results)
 assert.equal(pick([r('https://directory.example/brandstay','Brandstay Inn & Suites Smalltown'),r('https://www.brandstay.example/hotels/smalltown-inn-suites','Brandstay Inn & Suites Smalltown | Official site')]),'https://www.brandstay.example/hotels/smalltown-inn-suites')
 assert.equal(pick([r('https://www.brandstay.example/','Brandstay Inn & Suites Smalltown')]),null,'the front page is the one that already failed')
 assert.equal(pick([r('https://www.brandstay.example/hotels/othertown','Brandstay Inn & Suites Othertown')]),null,'another town\'s office')
 assert.equal(pick([r('https://www.brandstay.example/hotels/smalltown-lodge','Brandstay Lodge Smalltown')]),null,'another office of the brand in the same town')
 assert.equal(localPageAmong('Brandstay','Smalltown','brandstay.example',[r('https://www.brandstay.example/about','Brandstay Smalltown')]),null,'one word of its own is too little to tell an office from the brand')
})

test('a buyer whose proposed website is its chain\'s gets one search, and the local office page found on that website is opened and its people page read',async()=>{
 const listing='https://directory.example/hotels',root='https://brandstay.com/',office='https://brandstay.com/hotels/oakville-inn-suites',team='https://brandstay.com/hotels/oakville-inn-suites/team'
 const q='Brandstay Inn & Suites Oakville hosts forty staff in Oakville.'
 const listed={url:listing,title:'Hotels',page_age:null,text:'Hotels in Oakville. '+q}
 const front={url:root,title:'Brandstay',page_age:null,text:'Brandstay. Book a room at any of our four hundred hotels worldwide.',navigation_links:[]}
 const local={url:office,title:'Brandstay Inn & Suites Oakville',page_age:null,text:'Brandstay Inn & Suites Oakville. '+q,navigation_links:[team]}
 const people={url:team,title:'Team',page_age:null,text:'Brandstay Inn & Suites Oakville team. Dana Ruiz, General Manager. dana.ruiz@brandstay.com'}
 const bare={company:'Brandstay Inn & Suites Oakville',domain:null,person:null,title:null,email:null,signal:q,why:q,evidence_url:listing,proof:'listed',confidence:'medium'} as CheckedLead
 const base={company:'Brandstay Inn & Suites Oakville',domain:'brandstay.com',person:null,title:null,person_source_url:null,email:null,email_source_url:null,evidence_url:listing,evidence_quote:q,signal:q,why:q,competitive_relation:'end_buyer',status:'complete'}
 let siteSearches=0,turns=0;const notes:Record<string,unknown>[]=[]
 const got=await researchBuyer!(bare,{location:'Oakville, Ontario',offer:'Managed IT',roles:['General Manager']},{
  search:async qs=>{if(qs.includes('"Brandstay Inn & Suites Oakville" Oakville')){siteSearches++;return [{url:office,title:'Brandstay Inn & Suites Oakville',search_title:'Brandstay Inn & Suites Oakville | Official site',search_snippet:'Stay in Oakville.',text:null,page_age:null}]}return []},
  read:async u=>u===listing?listed:u===root?front:u===office?local:u===team?people:null,
  mx:async()=>true,publish:()=>{},note:e=>{notes.push(e)},
  ask:async()=>{turns++;return {action:'finish',record:turns===1?base:{...base,person:'Dana Ruiz',title:'General Manager',person_source_url:team,email:'dana.ruiz@brandstay.com',email_source_url:team}}}})
 assert.equal(siteSearches,1,'one search for its own page')
 assert.ok(notes.some(n=>(n.site_search as {local_page?:boolean})?.local_page===true),'the local page was found')
 assert.equal(got.person,'Dana Ruiz')
})

const directory='https://buyer.example/office/staff'
const lateBuyer=async(mail:string,source=directory,named?:object)=>{
 const proof={...page,text:'Buyer Offices. '+quote}
 const listing={...page,url:source,text:'Buyer Offices. Dana Ruiz, Office Manager. '+mail}
 const hit=profile('Dana Ruiz - Buyer Offices | LinkedIn')
 const emitted:CheckedLead[]=[],reads:string[]=[]
 let mx=0
 const result=await researchBuyer!(seed,{location:'Oakville',offer:'Managed IT',roles:['Office Manager']},{
  search:async qs=>qs.some(q=>q.includes('linkedin.com/in'))?[hit]:qs[0]==='"Dana Ruiz" "Buyer Offices"'?
   [{...listing,text:null,search_snippet:'Dana Ruiz, Office Manager. '+record.email}]:[],
  read:async u=>{reads.push(u);return u===url?proof:u===source?listing:null},mx:async()=>{mx++;return true},
  fitCheck:async p=>({action:'finish',record:p.includes('current job title')?{title:record.title,person_source_url:source}:{competitive_relation:'end_buyer',area:'not_stated'}}),
  ask:async()=>({action:'finish',record:named??{...noRoute,person:null,title:null,person_source_url:null}}),
  publish:l=>{emitted.push(l)}
 })
 assert.equal(result.person,record.person)
 assert.equal(result.title,record.title)
 assert.equal(result.linkedin_url,hit.url)
 assert.equal(result.evidence_url,url)
 assert.equal(result.evidence_quote,quote)
 assert.equal(result.proof,'confirmed')
 assert.deepEqual(emitted,[result])
 assert.deepEqual(reads,[url,source])
 return {result,mx}
}

test('a buying role confirmed during profile lookup keeps its own printed email and source, subject to suppression',async()=>{
 const {result,mx}=await lateBuyer(record.email)
 assert.equal(result.email,record.email)
 assert.equal(result.email_source_url,directory)
 assert.equal(result.contact_research?.reason,'verified_work_email')
 assert.equal(result.likely_email??null,null)
 assert.equal(mx,0)
 const {discoverApprove,discoverEmailLabel}=await import('../lib/discover/card.ts')
 const now=new Date('2026-12-15T00:00:00Z')
 const saved={source_kind:'discover',company_domain:result.domain,name:result.person,fit:4,why:result.why,event_date:'2026-12-14',date_status:'verified',enrichments:[
  {connector:'discover',kind:'person',value:result.person+', '+result.title,source_url:result.person_source_url},
  {connector:'discover',kind:'email',value:result.email,label:discoverEmailLabel(result.email,result.person,result.title),source_url:result.email_source_url},
 ]}
 assert.equal(discoverApprove(saved,now).ok,true)
 assert.deepEqual(discoverApprove({...saved,recipient_refused:'suppressed'},now),{ok:false,reason:'This address is on your do-not-contact list.'})
})

test('a title confirmed after a roleless profile can recover an omitted address but never replace a refused one',async()=>{
 const named={...noRoute,title:null}
 const {result}=await lateBuyer(record.email,directory,named)
 assert.equal(result.email,record.email)
 assert.equal(result.email_source_url,directory)
 assert.equal(result.contact_research?.reason,'verified_work_email')
 const refused=await lateBuyer(record.email,directory,{...named,email:'guessed.ruiz@buyer.example',email_source_url:url})
 assert.equal(refused.result.email,null)
 assert.equal(refused.result.email_source_url,null)
})

test('late buyer lookup refuses other people, ambiguity, shared inboxes, search snippets and third-party email sources',async()=>{
 for(const [mail,source] of [
  ['Dana Lee, Accountant. '+record.email,directory],
  [record.email+' or dana@buyer.example',directory],
  ['support@buyer.example',directory],
  ['No address published.',directory],
  [record.email,'https://news.example/staff'],
 ]){
  const {result}=await lateBuyer(mail,source)
  assert.equal(result.email,null)
  assert.equal(result.email_source_url,null)
  assert.equal(result.contact_research?.reason,'linkedin_only_no_verified_work_email')
 }
})

test('a shown buyer with nobody named: employees are found by their profile headline, and one is taken only when a page prints a buying role right after their name',async()=>{
 const {restPeopleLookup,peopleLookupResting}=await import('../lib/search/buyer-research-agent.ts')
 restPeopleLookup(Date.now(),0)
 const noOne={url,title:'Buyer Offices',page_age:null as string|null,text:'Buyer Offices. '+quote}
 const base={...record,person:null,title:null,person_source_url:null,email:null,email_source_url:null}
 const li=(slug:string,headline:string,snippet='Oakville · Buyer Offices')=>({url:'https://www.linkedin.com/in/'+slug,title:headline,search_title:headline,search_snippet:snippet,text:null,page_age:null})
 const news='https://news.example/buyer-offices-award'
 const article={url:news,title:'Buyer Offices wins award',page_age:null as string|null,text:'Buyer Offices won the service award on Friday. Dana Ruiz, Office Manager at Buyer Offices, accepted it. Lee Park, Summer Intern at Buyer Offices, clapped.'}
 const asked:string[][]=[];let roleAsked=0
 const run=(profiles:ReturnType<typeof li>[],answer:(prompt:string)=>unknown,slowMs=0)=>researchBuyer!(seed,{location:'Oakville',offer:'Managed IT',roles:['Office Manager','Facilities Manager']},{
  search:async qs=>{asked.push(qs);if(qs[0].startsWith('site:linkedin.com/in "Buyer Offices" Office Manager')){if(slowMs)await new Promise(r=>setTimeout(r,slowMs));return profiles}
   const who=/^"([^"]+)" "Buyer Offices"$/.exec(qs[0])?.[1];return who?[{url:news,title:'Buyer Offices wins award',search_title:'Buyer Offices wins award',search_snippet:who+' of Buyer Offices',text:null,page_age:null}]:[]},
  read:async u=>u===url?noOne:u===news?article:null,mx:async()=>true,publish:()=>{},
  fitCheck:async(p:string)=>{if(/current job title/.test(p)){roleAsked++;return {action:'finish',record:answer(p)}}return {action:'finish',record:{competitive_relation:'end_buyer',located_in:null,area:'not_stated',primary_business_quote:null}}},
  ask:async()=>({action:'finish',record:base})})
 const pick=(p:string)=>/PERSON: "Dana Ruiz"/.test(p)?{title:'Office Manager',person_source_url:news}:{title:null,person_source_url:null}
 const got=await run([li('sam-other','Sam Other - Another Firm | LinkedIn','Another Firm'),li('lee-park','Lee Park - Buyer Offices | LinkedIn'),li('dana-ruiz','Dana Ruiz - Buyer Offices | LinkedIn','Office manager · Buyer Offices')],pick)
 assert.equal(got.person,'Dana Ruiz');assert.equal(got.title,'Office Manager','the role a page prints right after the name')
 assert.equal(got.linkedin_url,'https://www.linkedin.com/in/dana-ruiz');assert.equal(got.contact_research?.reason,'linkedin_only_no_verified_work_email')
 assert.ok(!asked.flat().some(q=>q.includes('Sam Other')),'another employer\'s person is never looked up')
 assert.match(String(asked.flat().find(q=>q.startsWith('site:linkedin.com/in'))),/^site:linkedin\.com\/in "Buyer Offices" Office Manager$/,'one role, no bracketed alternatives: the free engines answer nothing to those')
 // the model names a role the page does not print after that person: not taken
 const guessed=await run([li('lee-park','Lee Park - Buyer Offices | LinkedIn')],()=>({title:'Office Manager',person_source_url:news}))
 assert.equal(guessed.person??null,null,'Lee Park is printed as an intern; a buying role is not theirs')
 // at most two people are checked
 roleAsked=0
 await run([li('a-one','Avery One - Buyer Offices | LinkedIn'),li('b-two','Blake Two - Buyer Offices | LinkedIn'),li('c-three','Casey Three - Buyer Offices | LinkedIn')],()=>({title:null,person_source_url:null}))
 assert.equal(roleAsked<=2,true,'the top two, no more')
 // a slow search service: the lookup rests, and the next buyer's lookup is skipped
 restPeopleLookup(Date.now(),0)
 const realNow=Date.now;let shift=0;Date.now=()=>realNow()+shift
 try{
  const slowRun=researchBuyer!(seed,{location:'Oakville',offer:'Managed IT',roles:['Office Manager']},{
   search:async qs=>{if(qs[0].startsWith('site:linkedin.com/in')){shift+=20_000;return [li('dana-ruiz','Dana Ruiz - Buyer Offices | LinkedIn')]}return []},
   read:async u=>u===url?noOne:null,mx:async()=>true,publish:()=>{},fitCheck:async()=>({action:'finish',record:{competitive_relation:'end_buyer',located_in:null,area:'not_stated',primary_business_quote:null,title:null,person_source_url:null}}),ask:async()=>({action:'finish',record:base})})
  await slowRun
  assert.equal(peopleLookupResting(),true,'a search that took twenty seconds rests the lookup')
  const before=asked.length
  const skipped=await run([li('dana-ruiz','Dana Ruiz - Buyer Offices | LinkedIn')],pick)
  assert.equal(asked.slice(before).flat().some(q=>q.startsWith('site:linkedin.com/in "Buyer Offices"')),false,'while resting, no lookup search is made')
  assert.equal(skipped.person??null,null)
  shift+=200_000
  assert.equal(peopleLookupResting(),false,'and it resumes after the rest')
 }finally{Date.now=realNow;restPeopleLookup(Date.now(),0)}
})
