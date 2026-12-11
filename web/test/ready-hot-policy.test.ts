import test from 'node:test'
import assert from 'node:assert/strict'
import * as card from '../lib/discover/card.ts'
import { discoverStatesFromRows } from '../lib/discover/state-db.ts'

const buyer = { source_kind:'discover', name:'Dana Ruiz', company_domain:'buyer.example', fit:4, intent:3,
 signal:'Runs weekly catered breakfasts for its forty office employees.', why:'Runs weekly catered breakfasts for its forty office employees.',
 event_date:null, date_status:'undated', review_reason:null as string|null, enrichments:[
 {connector:'discover',kind:'person',value:'Dana Ruiz, Office Manager',source_url:'https://buyer.example/team'},
 {connector:'discover',kind:'email',value:'dana.ruiz@buyer.example',label:card.PAGE_PROVEN_EMAIL_LABEL,source_url:'https://buyer.example/team'}] }
test('undated real buyer with named verified work email and specific reason is READY',()=>{
 assert.equal(card.discoverState(buyer),'ready_email')
 assert.equal(card.discoverNotReady(buyer),null)
})
test('missing person, missing verified email, generic inbox, competitor, or missing reason is not READY',()=>{
 const bad=[{...buyer,name:'',enrichments:[]},{...buyer,enrichments:buyer.enrichments.slice(0,1)},
 {...buyer,enrichments:[buyer.enrichments[0],{...buyer.enrichments[1],value:'info@buyer.example'}]},
 {...buyer,review_reason:'competitor'}, {...buyer,why:'',signal:''}]
 for(const row of bad) assert.notEqual(card.discoverState(row),'ready_email')
})
test('LinkedIn alone is not a verified work email',()=>{
 assert.notEqual(card.discoverState({...buyer,enrichments:[buyer.enrichments[0],{connector:'discover',kind:'linkedin',value:'https://linkedin.com/in/dana-ruiz',source_url:'https://buyer.example/team'}]}),'ready_email')
})
test('HOT requires all READY checks plus a verified non-future event date; HOT sorts first',()=>{
 const today = new Date().toISOString().slice(0,10)
 const hot = {...buyer,event_date:today,event_date_proof:'page_bound'}
 assert.equal(card.discoverHeat(buyer),'READY')
 assert.equal(card.discoverHeat(hot),'HOT')
 assert.equal(card.discoverHeat({...hot,event_date_proof:null}),'READY')
 assert.equal(card.discoverHeat({...hot,event_date:'2999-01-01'}),'READY')
 assert.equal(card.discoverHeat({...hot,enrichments:[]} ),null)
 assert.ok(card.discoverHeatRank(hot)<card.discoverHeatRank(buyer))
})
test('stored-row counters use the same undated READY verdict',()=>{
 const rows=[{...buyer,id:'lead-a',scan_job_id:'job-a',quarantined_at:null}]
 const stored=buyer.enrichments.map(row=>({...row,lead_id:'lead-a',label:'label' in row?(row.label ?? null):null}))
 const states=discoverStatesFromRows(rows,stored).get('job-a')!
 assert.equal(states.get('lead-a'),'ready_email')
 assert.equal(card.discoverCounts(states.values()).ready,1)
 assert.equal(card.discoverCounts(['ready_linkedin']).ready,1)
})
test('an unverified address does not become READY',()=>{
 assert.notEqual(card.discoverState({...buyer,enrichments:[buyer.enrichments[0],{...buyer.enrichments[1],label:'published on a public page'}]}),'ready_email')
})
test('date-only review state does not block READY, but unverified buyer proof still does',()=>{
 assert.equal(card.discoverState({...buyer,review_reason:'event_timing_unconfirmed'}),'ready_email')
 assert.notEqual(card.discoverState({...buyer,review_reason:'source_review_required'}),'ready_email')
})
test('verified named LinkedIn buyers are contactable, without inventing a verified work email',()=>{
 const channel=(card as unknown as {discoverContactChannel:(lead:typeof buyer & {review_reason?:string|null})=>'email'|'linkedin'|null}).discoverContactChannel
 assert.equal(typeof channel,'function')
 const linked={...buyer,enrichments:[buyer.enrichments[0],{connector:'discover',kind:'linkedin',value:'https://linkedin.com/in/dana-ruiz',source_url:'https://buyer.example/team'}]}
 assert.equal(channel(linked),'linkedin')
 assert.notEqual(card.discoverState(linked),'ready_email')
 assert.equal(channel(buyer),'email')
 assert.equal(channel({...linked,review_reason:'competitor'}),null)
 assert.equal(channel({...linked,review_reason:'source_review_required'}),null)
 assert.equal(channel({...linked,enrichments:[]}),null)
})
test('named verified LinkedIn buyers are READY for manual contact, never approved as email recipients',()=>{
 const linked={...buyer,enrichments:[buyer.enrichments[0],{connector:'discover',kind:'linkedin',value:'https://linkedin.com/in/dana-ruiz',source_url:'https://buyer.example/team'}]}
 assert.equal(card.discoverState(linked),'ready_linkedin')
 assert.equal(card.discoverReady(card.discoverState(linked)),true)
 assert.equal(card.discoverHeat(linked),'READY')
 assert.equal(card.discoverContactChannel(linked),'linkedin')
 assert.equal(card.discoverApprove(linked).ok,false)
 assert.equal(card.discoverContact(linked)?.email,null)
 assert.equal(card.discoverCounts(['ready_linkedin']).ready,1)
 for(const bad of [{...linked,review_reason:'competitor'},{...linked,why:'',signal:''},{...linked,quarantined_at:1},{...linked,enrichments:[]}])assert.equal(card.discoverReady(card.discoverState(bad)),false)
})
test('likely email stays visibly unverified and never grants email readiness or approval',()=>{
 assert.equal(typeof card.discoverLikelyEmail,'function')
 const likely={...buyer,enrichments:[buyer.enrichments[0],{connector:'discover',kind:'likely_email',value:'dana.ruiz@buyer.example',label:'Likely email — not verified',source_url:'https://buyer.example/team'}]}
 assert.equal(card.discoverLikelyEmail(likely)?.address,'dana.ruiz@buyer.example')
 assert.equal(card.discoverContact(likely)?.email,null)
 assert.equal(card.discoverApprove(likely).ok,false)
 assert.equal(card.discoverReady(card.discoverState(likely)),false)
 for(const address of ['info@buyer.example','other.person@buyer.example','dana.ruiz@elsewhere.example']){
  assert.equal(card.discoverLikelyEmail({...likely,enrichments:[likely.enrichments[0],{...likely.enrichments[1],value:address}]}),null)
 }
})
