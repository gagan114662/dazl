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
