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
test('LinkedIn identity refuses unseen, company-only, former, wrong-employer, wrong-role and ambiguous profiles',()=>{
 const invalid=[[],[result('Renee Martin - Office Manager - Other Properties | LinkedIn')],[result('Renee Martin - Lumen Properties | LinkedIn')],[result('Renee Martin - Former Office Manager - Lumen Properties | LinkedIn')],[result('Renee Martin - Assistant to Office Manager - Lumen Properties | LinkedIn')],[result('Renee Martin - Office Manager - Lumen Properties | LinkedIn','https://linkedin.com/company/lumen-properties')],[result('Renee Martin - Office Manager - Lumen Properties | LinkedIn'),result('Renee Martin - Office Manager - Lumen Properties | LinkedIn','https://linkedin.com/in/another-renee-martin')]]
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
