// Owner decision 2026-12-12: a person matched by name and employer on a LinkedIn result with no role is contactable on LinkedIn,
// shown as "contact found, role not confirmed". Without that marker a person with no role is still not a LinkedIn contact.
import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverState, ROLE_NOT_CONFIRMED } from '../lib/discover/card.ts'
const lead=(label:string)=>({source_kind:'discover',name:'Neha Chopra',company_domain:'sawcplanners.example',fit:4,intent:3,
 signal:'SAWC Planners plans corporate events and weddings in Oakville.',why:'SAWC Planners plans corporate events and weddings in Oakville.',event_date:null,date_status:'undated',review_reason:null,
 enrichments:[{connector:'discover',kind:'person',value:'Neha Chopra',label,source_url:'https://ca.linkedin.com/in/neha-chopra-1'},{connector:'discover',kind:'linkedin',value:'https://ca.linkedin.com/in/neha-chopra-1',label:'linked from a public page',source_url:'https://ca.linkedin.com/in/neha-chopra-1'}]})
test('a LinkedIn contact whose role is not confirmed is ready on LinkedIn; a roleless person without that marker is not',()=>{
 assert.equal(discoverState(lead(ROLE_NOT_CONFIRMED) as never),'ready_linkedin')
 assert.equal(discoverState(lead('named on a public page') as never),'no_contact')
})
