import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
// Owner decision 2026-12-12 (the later one): a person matched by name and employer with no confirmed role is NOT a ready lead.
// They are listed in their own bucket, "Contact found, role unconfirmed", with the route to them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverHeat, discoverRoleUnconfirmed, discoverState, gatekeeperTitle, notBuyerLabel, GATEKEEPER_LABEL, ROLE_NOT_CONFIRMED, ROLE_UNCONFIRMED_LABEL, PAGE_PROVEN_EMAIL_LABEL } from '../lib/discover/card.ts'
// #2198 (owner decision): Ready needs a dated reason, so a fixture meant to be ready carries a recent page date
const lead=(label:string)=>({source_kind:'discover',name:'Neha Chopra',company_domain:'sawcplanners.example',fit:4,intent:3,
 signal:'SAWC Planners plans corporate events and weddings in Oakville.',why:'SAWC Planners plans corporate events and weddings in Oakville.',event_date:new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10),date_status:'verified',review_reason:null,
 enrichments:[{connector:'discover',kind:'person',value:'Neha Chopra',label,source_url:'https://ca.linkedin.com/in/neha-chopra-1'},{connector:'discover',kind:'linkedin',value:'https://ca.linkedin.com/in/neha-chopra-1',label:'linked from a public page',source_url:'https://ca.linkedin.com/in/neha-chopra-1'}]})
test('a contact whose role is not confirmed is not ready; it is its own bucket with the route to them',()=>{
 const l=lead(ROLE_NOT_CONFIRMED)
 assert.equal(discoverState(l as never),'no_contact');assert.equal(discoverHeat(l as never),null)
 assert.equal(discoverRoleUnconfirmed(l as never),'linkedin');assert.equal(ROLE_UNCONFIRMED_LABEL,'Contact found, role unconfirmed')
 const mail={...l,enrichments:[{...l.enrichments[0],source_url:'https://sawcplanners.example/contact'},{connector:'discover',kind:'email',value:'neha.chopra@sawcplanners.example',label:PAGE_PROVEN_EMAIL_LABEL,source_url:'https://sawcplanners.example/contact'}]}
 assert.equal(discoverState(mail as never),'no_contact');assert.equal(discoverRoleUnconfirmed(mail as never),'email')
})
test('a confirmed role keeps the manual profile route; a roleless person with no route is in neither',()=>{
 const titled={...lead('named on a public page'),enrichments:[{...lead('x').enrichments[0],value:'Neha Chopra, Founder',label:'named on a public page'},lead('x').enrichments[1]]}
 assert.equal(discoverState(titled as never),'ready_linkedin');assert.equal(discoverRoleUnconfirmed(titled as never),null)
 assert.equal(discoverState(lead('named on a public page') as never),'no_contact');assert.equal(discoverRoleUnconfirmed(lead('named on a public page') as never),null)
 const noRoute={...lead(ROLE_NOT_CONFIRMED),enrichments:[lead(ROLE_NOT_CONFIRMED).enrichments[0]]}
 assert.equal(discoverRoleUnconfirmed(noRoute as never),null)
 assert.equal(discoverRoleUnconfirmed({...lead(ROLE_NOT_CONFIRMED),review_reason:'source_review_required'} as never),null,'held for review: in no bucket')
})

test('an assistant or receptionist is a route, not the buyer: never ready, in the same separate bucket under its own words',()=>{
 const withTitle=(title:string)=>({...lead('named on a public page'),company_domain:'sawcplanners.example',enrichments:[{connector:'discover',kind:'person',value:'Neha Chopra, '+title,label:'named on a public page',source_url:'https://sawcplanners.example/team'},{connector:'discover',kind:'email',value:'neha.chopra@sawcplanners.example',label:PAGE_PROVEN_EMAIL_LABEL,source_url:'https://sawcplanners.example/team'},acceptedMailbox('neha.chopra@sawcplanners.example')]})
 for(const title of ['Assistant to Sam McDadi','Executive Assistant','Executive Assistant to the CEO','Personal Assistant','Administrative Assistant','Receptionist','Front Desk Coordinator','EA to the President']){
  const l=withTitle(title)
  assert.equal(discoverState(l as never),'no_contact',title);assert.equal(discoverHeat(l as never),null,title)
  assert.equal(discoverRoleUnconfirmed(l as never),'email',title);assert.equal(notBuyerLabel(l as never),GATEKEEPER_LABEL,title)
 }
 for(const title of ['Office Manager','Administrator','Assistant Principal','Assistant General Manager','Events & Rentals Manager','Head of School','Broker of Record','Director of Administration']){
  assert.equal(gatekeeperTitle(title),false,title);assert.equal(discoverState(withTitle(title) as never),'ready_email',title)
 }
 assert.equal(notBuyerLabel(lead(ROLE_NOT_CONFIRMED) as never),ROLE_UNCONFIRMED_LABEL)
})
