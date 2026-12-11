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
