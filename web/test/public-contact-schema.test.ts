import test from 'node:test'
import assert from 'node:assert/strict'
import * as schema from '../lib/contacts/public-schema.ts'
test('schema.org Person keeps named role and published email with its organization, never invents missing fields',()=>{
 const people=schema.publicPeople([JSON.stringify({'@graph':[{'@type':'Organization','@id':'https://buyer.example/#org',name:'Buyer Offices'},{'@type':'Person',name:'Dana Ruiz',jobTitle:'Office Manager',email:'mailto:dana.ruiz@buyer.example',worksFor:{'@id':'https://buyer.example/#org'}}]})])
 assert.deepEqual(people,[{name:'Dana Ruiz',role:'Office Manager',email:'dana.ruiz@buyer.example',employer:'Buyer Offices'}])
})
test('malformed, oversized and non-person schema cannot become contacts',()=>{
 assert.deepEqual(schema.publicPeople(['{broken',JSON.stringify({'@type':'Organization',name:'Office Manager',email:'info@buyer.example'})]),[])
})
import {verifyContact} from '../lib/discover/enrich.ts'
import type {SeenPage} from '../lib/discover/agent.ts'
test('a published Person record can bind name, role and mailbox without pretending it was rendered body text',()=>{
 const url='https://buyer.example/team'
 const page={url,title:'Buyer Offices team',text:'Buyer Offices team directory.',page_age:null,structured_contacts:[{name:'Dana Ruiz',role:'Office Manager',email:'dana.ruiz@buyer.example',employer:'Buyer Offices'}]} as SeenPage
 const lead={company:'Buyer Offices',domain:'buyer.example',person:null} as Parameters<typeof verifyContact>[0]
 const proposed={domain:'buyer.example',person:'Dana Ruiz',title:'Office Manager',person_source_url:url,linkedin_url:null,email:'dana.ruiz@buyer.example',email_source_url:url}
 const got=verifyContact(lead,proposed,new Map([[url,page]]))
 assert.equal(got.person,'Dana Ruiz');assert.equal(got.email,'dana.ruiz@buyer.example')
 const wrong={...page,structured_contacts:[{...page.structured_contacts![0],employer:'Unrelated News Agency'}]}
 assert.equal(verifyContact(lead,proposed,new Map([[url,wrong]])).person,null)
})
// A Person record with no employer counts as the company's only on the company's own team, staff, contact or about page,
// in any language (/zespol), never on an article of its site whose slug merely holds such a word (CodeRabbit on #2232):
// an article's Person records are its guests. Both the person check and the published-email check go by this.
test('a Person record with no employer counts on an own localized team page, never on an own article page',()=>{
 const lead={company:'Buyer Offices',domain:'buyer.example',person:null} as Parameters<typeof verifyContact>[0]
 const record={name:'Dana Ruiz',role:'Office Manager',email:'dana.ruiz@buyer.example',employer:null}
 for(const [url,kept] of [['https://buyer.example/zespol',true],['https://buyer.example/pl/kontakt/',true],['https://buyer.example/blog/people-of-the-year',false],['https://buyer.example/aktualnosci/zespol-roku-2026',false]] as const){
  const page={url,title:'Buyer Offices',text:'Buyer Offices.',page_age:null,structured_contacts:[record]} as SeenPage
  const got=verifyContact(lead,{domain:'buyer.example',person:'Dana Ruiz',title:'Office Manager',person_source_url:url,linkedin_url:null,email:'dana.ruiz@buyer.example',email_source_url:url},new Map([[url,page]]))
  assert.equal(got.person,kept?'Dana Ruiz':null,'person on '+url)
  assert.equal(got.email,kept?'dana.ruiz@buyer.example':null,'email on '+url)
 }
})
// The published-email check on its own: the buyer is already named on the lead and the candidate brings no person,
// so only the Person record's email can tie the address to them (CodeRabbit on #2232).
test('with the buyer already on the lead, a Person record email with no employer counts on an own team page, never on an own article',()=>{
 const lead={company:'Buyer Offices',domain:'buyer.example',person:'Dana Ruiz'} as Parameters<typeof verifyContact>[0]
 const record={name:'Dana Ruiz',role:'Office Manager',email:'dr@buyer.example',employer:null}
 for(const [url,kept] of [['https://buyer.example/zespol',true],['https://buyer.example/blog/people-of-the-year',false],['https://buyer.example/aktualnosci/zespol-roku-2026',false]] as const){
  const page={url,title:'Buyer Offices',text:'Buyer Offices.',page_age:null,structured_contacts:[record]} as SeenPage
  const got=verifyContact(lead,{domain:'buyer.example',person:null,title:null,person_source_url:null,linkedin_url:null,email:'dr@buyer.example',email_source_url:url},new Map([[url,page]]))
  assert.equal(got.email,kept?'dr@buyer.example':null,'email on '+url)
 }
})
