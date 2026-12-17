import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyContact, type Enriched } from '../lib/discover/enrich.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
const profile='https://www.linkedin.com/in/renee-martin'
const employer='https://lumen.example/about'
const lead={company:'Lumen Properties',domain:null,person:null} as unknown as Parameters<typeof verifyContact>[0]
const candidate:Enriched={domain:'lumen.example',person:'Renee Martin',title:'Office Manager',person_source_url:profile,linkedin_url:profile,email:'rmartin@lumen.example',email_source_url:employer}
const companyPage:SeenPage={url:employer,title:'Lumen Properties',text:'Lumen Properties manages commercial offices in Oakville.',page_age:null}
const result=(title:string,url=profile):SeenPage=>({url,title,text:null,page_age:null})
const seen=(profiles:SeenPage[])=>new Map([companyPage,...profiles].map(p=>[p.url,p]))
test('an observed LinkedIn profile can verify a named buying-role person when the profile body is blocked',()=>{
 const got=verifyContact(lead,candidate,seen([result('Renee Martin - Office Manager - Lumen Properties | LinkedIn')]))
 assert.equal(got.person,'Renee Martin');assert.equal(got.title,'Office Manager');assert.equal(got.person_source_url,profile);assert.equal(got.linkedin_url,profile)
 assert.equal(got.email,null,'a guessed company-pattern address is not source-verified');assert.equal(got.email_source_url,null)
})
test('LinkedIn identity refuses unseen, former, wrong-employer, assistant and ambiguous profiles, and a company page',()=>{
 const invalid=[[],[result('Renee Martin - Office Manager - Other Properties | LinkedIn')],[result('Dana Ruiz - Lumen Properties | LinkedIn')],[result('Renee Martin - formerly Lumen Properties | LinkedIn')],[result('Renee Martin - Lumen Properties | LinkedIn'),result('Renee Martin - Lumen Properties | LinkedIn','https://linkedin.com/in/another-renee-martin')],[result('Renee Martin - Former Office Manager - Lumen Properties | LinkedIn')],[result('Renee Martin - Assistant to Office Manager - Lumen Properties | LinkedIn')],[result('Renee Martin - Office Manager - Lumen Properties | LinkedIn','https://linkedin.com/company/lumen-properties')],[result('Renee Martin - Office Manager - Lumen Properties | LinkedIn'),result('Renee Martin - Office Manager - Lumen Properties | LinkedIn','https://linkedin.com/in/another-renee-martin')]]
 for(const profiles of invalid){const got=verifyContact(lead,candidate,seen(profiles));assert.equal(got.person,null);assert.equal(got.linkedin_url,null);assert.equal(got.email,null)}
})
test('LinkedIn contact fallback does not require guessing a company website domain',()=>{
 const got=verifyContact(lead,{...candidate,domain:null},seen([result('Renee Martin - Office Manager - Lumen Properties | LinkedIn')]))
 assert.equal(got.person,'Renee Martin');assert.equal(got.linkedin_url,profile);assert.equal(got.domain,null);assert.equal(got.email,null)
})
test('a role at another employer cannot borrow the target company from a separate headline clause',()=>{
 const got=verifyContact(lead,candidate,seen([result('Renee Martin - Office Manager at Other Properties | Helping Lumen Properties | LinkedIn')]))
 assert.equal(got.person,null);assert.equal(got.linkedin_url,null)
})
test('an indexed LinkedIn employer field can corroborate its separate role headline, never an arbitrary mention',()=>{
 const observed={...result('Renee Martin - Office Manager | LinkedIn'),search_snippet:'Office Manager · Experience: Lumen Properties · Location: Oakville'}
 const got=verifyContact(lead,candidate,seen([observed]))
 assert.equal(got.person,'Renee Martin');assert.equal(got.linkedin_url,profile);assert.equal(got.email,null)
 for(const row of [{...observed,search_snippet:'Helping clients such as Lumen Properties'}, {...observed,title:'Renee Martin - Office Manager at Other Properties | LinkedIn'}, {...observed,search_snippet:'Former Office Manager · Experience: Lumen Properties · Location: Oakville'}]){
  assert.equal(verifyContact(lead,candidate,seen([row])).person,null)
 }
})
// A search engine cuts a long result title short ("... at Halton District ...") and prints the same headline in full at the start of
// the snippet. The full headline is read from there only when it continues the visible part of the title, word for word.
const board={company:'Halton District School Board',domain:null,person:null} as unknown as Parameters<typeof verifyContact>[0]
const boardPage:SeenPage={url:'https://hdsb.example/purchasing',title:'Purchasing',text:'Halton District School Board purchasing department.',page_age:null}
const buyer:Enriched={domain:'hdsb.example',person:'Amanda Chatelain',title:'Supervisor – Purchasing',person_source_url:null,linkedin_url:null,email:null,email_source_url:null}
const cut=(title:string,snippet:string,url='https://ca.linkedin.com/in/amanda-chatelain-5b71b971'):SeenPage=>({url,title,search_title:title,search_snippet:snippet,text:null,page_age:null} as SeenPage)
const check=(p:SeenPage,c=buyer)=>verifyContact(board,c,new Map([boardPage,p].map(x=>[x.url,x])))
test('a result title cut short by the search engine is completed from the snippet that repeats it in full',()=>{
 const got=check(cut('Amanda Chatelain - Supervisor - Purchasing at Halton District ...','Supervisor - Purchasing at Halton District School Board · Experience: Halton District School Board · Education: Brock University · Location: Smithville'))
 assert.equal(got.person,'Amanda Chatelain');assert.equal(got.linkedin_url,'https://ca.linkedin.com/in/amanda-chatelain-5b71b971');assert.equal(got.email,null)
 const unicode=check(cut('Amanda Chatelain - Supervisor - Purchasing at Halton District …','Supervisor - Purchasing at Halton District School Board · 78 connections on LinkedIn.'))
 assert.equal(unicode.person,'Amanda Chatelain')
})
test('a cut title is not completed from a snippet that says something else, another employer, or a job that is over',()=>{
 for(const [title,snippet] of [
  ['Amanda Chatelain - Supervisor - Purchasing at Halton District ...','Purchasing professional with ten years in the public sector · Experience: Peel District School Board'],
  ['Amanda Chatelain - Supervisor - Purchasing at Halton District ...','Supervisor - Purchasing at Halton District Catholic School Board · Location: Burlington'],
  ['Amanda Chatelain - Supervisor - Purchasing at Halton District ...','Supervisor - Purchasing at Halton District School Board (former) · Now retired'],
  ['Amanda Chatelain - Buyer at ...','Supervisor - Purchasing at Halton District School Board · Location: Smithville'],
  ['Amanda Chatelain - Supervisor - Purchasing at Halton District ...',''],
 ]){const got=check(cut(title,snippet));assert.equal(got.person,null,snippet);assert.equal(got.linkedin_url,null)}
})
// A company listed under initials ("CMB Weddings & Events") whose own website is the spelled-out name (creativemindbox.example):
// a profile that names the spelled-out company is the same employer, once that website is established as the company's own.
const cmb={company:'CMB Weddings & Events',domain:null,person:null} as unknown as Parameters<typeof verifyContact>[0]
const cmbSite:SeenPage={url:'https://creativemindbox.example/',title:'CMB Weddings & Events',text:'CMB Weddings & Events plans weddings in Oakville.',page_age:null}
const planner:Enriched={domain:'creativemindbox.example',person:'Nina Santos',title:'Creative Director & Founder',person_source_url:null,linkedin_url:null,email:null,email_source_url:null}
const nina=(snippet:string,title='Nina Santos - Creative Director & Founder at Creative Mind ...'):SeenPage=>({url:'https://ca.linkedin.com/in/nina-santos-09464212/fr',title,search_title:title,search_snippet:snippet,text:null,page_age:null} as SeenPage)
const cmbCheck=(p:SeenPage,site=cmbSite,c=planner)=>verifyContact(cmb,c,new Map([site,p].map(x=>[x.url,x])))
test('initials in a listed name are the spelled-out words of the company\'s own established website',()=>{
 const got=cmbCheck(nina('Creative Director & Founder at Creative Mind Box Weddings & Events · At the helm of events production.'))
 assert.equal(got.person,'Nina Santos');assert.equal(got.linkedin_url,'https://ca.linkedin.com/in/nina-santos-09464212/fr');assert.equal(got.domain,'creativemindbox.example')
})
test('the spelled-out name counts only for the established website, and only when the profile spells out exactly its words',()=>{
 const refused=(got:Enriched,why:string)=>{assert.equal(got.person,null,why);assert.equal(got.linkedin_url,null,why)}
 refused(cmbCheck(nina('Creative Director & Founder at Creative Minds Agency · Toronto',  'Nina Santos - Creative Director & Founder at Creative Minds ...')),'another employer')
 refused(cmbCheck(nina('Creative Director & Founder at Creative Mind Box Studios · Toronto')),'the rest of the name differs')
 refused(cmbCheck(nina('Creative Director & Founder at Creative Mind Box Weddings & Events · x'),{...cmbSite,text:null}),'the website was never read, so it is not established')
 refused(cmbCheck(nina('Creative Director & Founder at Creative Mind Box Weddings & Events · x'),{...cmbSite,url:'https://weddingdirectory.example/cmb'},{...planner,domain:'weddingdirectory.example'}),'a directory is not the company\'s website')
})
test('spelled-out words seen somewhere never establish a website as the company\'s own',()=>{
 const other={company:'Acme Planners',domain:null,person:null} as unknown as Parameters<typeof verifyContact>[0]
 const site:SeenPage={url:'https://creativemindbox.example/',title:'Welcome',text:'We plan weddings in Oakville.',page_age:null}
 const got=verifyContact(other,{...planner,person:null,title:null},new Map([site,nina('Creative Director & Founder at Creative Mind Box Weddings & Events · x')].map(x=>[x.url,x])))
 assert.equal(got.domain,null)
})
// A LinkedIn result's title often reads only "Name - Company"; the role then stands in the same result's own description
// ("My name is Diane Mihalek, President of DCM Event Management"). That sentence is the profile's own text: a role joined to
// this employer there verifies the person. A role at another employer, a job that is over, or an assistant's line does not.
test('the role may be read from the same LinkedIn result\'s description when it is joined to this employer there',()=>{
 const withSnippet=(title:string,snippet:string):SeenPage=>({url:profile,title,search_title:title,search_snippet:snippet,text:null,page_age:null} as SeenPage)
 const c={...candidate,title:'President'}
 const got=verifyContact(lead,c,seen([withSnippet('Renee Martin, CITP - Lumen Properties - LinkedIn','The great re-introduction! My name is Renee Martin, President of Lumen Properties. As I arrived in Morocco the WHO announced a pandemic.')]))
 assert.equal(got.person,'Renee Martin');assert.equal(got.title,'President');assert.equal(got.linkedin_url,profile)
 for(const [why,snippet] of [
  ['a job that is over','Formerly President of Lumen Properties, Renee now consults.'],
  ['someone else\'s assistant','Assistant to the President of Lumen Properties.'],
 ] as const){const no=verifyContact(lead,c,seen([withSnippet('Renee Martin - Lumen Properties - LinkedIn',snippet)]));assert.equal(no.person,null,why);assert.equal(no.linkedin_url,null,why)}
 // A role the description ties to another employer is never taken: the person stays a contact with the role left blank.
 for(const snippet of ['Renee Martin, President of Other Properties, speaks about Lumen Properties.','Renee Martin works with Lumen Properties and many presidents.']){
  const blank=verifyContact(lead,c,seen([withSnippet('Renee Martin - Lumen Properties - LinkedIn',snippet)]));assert.equal(blank.person,'Renee Martin');assert.equal(blank.title,null,snippet)}
})

// Owner decision 2026-12-12: name and employer on a LinkedIn result, with no role in it, is a contact with the role left blank.
test('a LinkedIn result that names the person and this employer, with no role, is a contact whose role is not confirmed',()=>{
 const got=verifyContact(lead,candidate,seen([result('Renee Martin - Lumen Properties | LinkedIn')]))
 assert.equal(got.person,'Renee Martin');assert.equal(got.title,null,'a role no source prints is never kept');assert.equal(got.linkedin_url,profile);assert.equal(got.person_source_url,profile);assert.equal(got.email,null)
 const withLegal=verifyContact(lead,candidate,seen([result('Renee Martin, CITP - Lumen Properties Inc. - LinkedIn')]))
 assert.equal(withLegal.person,'Renee Martin');assert.equal(withLegal.title,null)
 for(const [why,title] of [['a headline that says more is judged by the role rule','Renee Martin - Office Manager - Lumen Properties | LinkedIn'],['helping is not employment','Renee Martin - Helping Lumen Properties | LinkedIn'],['another employer','Renee Martin - Other Properties | LinkedIn']] as const){
  const no=verifyContact(lead,{...candidate,title:'Chief Executive'},seen([result(title)]));assert.equal(no.person,null,why)}
})
