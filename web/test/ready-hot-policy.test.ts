import { acceptedMailbox } from './helpers/mailbox-evidence.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import * as card from '../lib/discover/card.ts'
import { discoverStatesFromRows } from '../lib/discover/state-db.ts'

// Owner decision 2026-12-13 (#2198), replacing the no-date READY of 4fb339bc: "Ready needs a date. A buyer stays in research until a
// dated reason is found, per the spec and our definition of done (dazl = leads with proof)." READY keeps 4fb339bc's other checks (a fit
// grade, a specific reason, and a page-proven work email with positive domain routing or exact acceptance under #1980).
// HOT also requires a machine-proven current event day.
const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0,10)
const buyer = { source_kind:'discover', name:'Dana Ruiz', company_domain:'buyer.example', fit:4, intent:3,
 signal:'Runs weekly catered breakfasts for its forty office employees.', why:'Runs weekly catered breakfasts for its forty office employees.',
 event_date:tenDaysAgo as string|null, date_status:'verified', timing_note:null as string|null, event_date_proof:null as string|null, review_reason:null as string|null, enrichments:[
 {connector:'discover',kind:'person',value:'Dana Ruiz, Office Manager',source_url:'https://buyer.example/team'},
 {connector:'discover',kind:'email',value:'dana.ruiz@buyer.example',label:card.PAGE_PROVEN_EMAIL_LABEL,source_url:'https://buyer.example/team'}, acceptedMailbox('dana.ruiz@buyer.example')] }
test('a real buyer with a dated reason, named verified work email and specific reason is READY',()=>{
 assert.equal(card.discoverState(buyer),'ready_email')
 assert.equal(card.discoverNotReady(buyer),null)
})
test('Ready needs a date: undated, index-only, stale or future-dated reasons stay in Research (#2198)',()=>{
 const undated={...buyer,event_date:null,date_status:'undated'}
 assert.equal(card.discoverState(undated),'research')
 assert.match(card.discoverNotReady(undated) ?? '',/^the signal has no date/)
 assert.equal(card.discoverApprove(undated).ok,false)
 const index={...buyer,timing_note:'The page prints no date. This is the day the search index dates the page.'}
 const stale={...buyer,event_date:new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0,10)}
 const future={...buyer,event_date:new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0,10)}
 for(const row of [index,stale,future]){ assert.equal(card.discoverState(row),'research'); assert.equal(card.discoverHeat(row),null) }
})
test('missing person, missing verified email, generic inbox, competitor, or missing reason is not READY',()=>{
 const bad=[{...buyer,name:'',enrichments:[]},{...buyer,enrichments:buyer.enrichments.slice(0,1)},
 {...buyer,enrichments:[buyer.enrichments[0],{...buyer.enrichments[1],value:'info@buyer.example'},acceptedMailbox('info@buyer.example')]},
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
 // #2198: a future date is not a dated reason, so the lead is not READY at all (was READY under 4fb339bc)
 assert.equal(card.discoverHeat({...hot,event_date:'2999-01-01'}),null)
 assert.equal(card.discoverHeat({...hot,enrichments:[]} ),null)
 assert.ok(card.discoverHeatRank(hot)<card.discoverHeatRank(buyer))
})
test('stored-row counters use the same dated READY verdict, and count an undated buyer as research',()=>{
 const rows=[{...buyer,id:'lead-a',scan_job_id:'job-a',quarantined_at:null},{...buyer,event_date:null,date_status:'undated',id:'lead-b',scan_job_id:'job-a',quarantined_at:null}]
 const stored=['lead-a','lead-b'].flatMap(lead_id=>buyer.enrichments.map(row=>({...row,lead_id,label:'label' in row?(row.label ?? null):null})))
 const states=discoverStatesFromRows(rows,stored).get('job-a')!
 assert.equal(states.get('lead-a'),'ready_email')
 assert.equal(states.get('lead-b'),'research')
 assert.equal(card.discoverCounts(states.values()).ready,1)
 assert.equal(card.discoverCounts(states.values()).research,1)
 assert.equal(card.discoverCounts(['ready_linkedin']).ready,0)
})
test('an unverified address does not become READY',()=>{
 assert.notEqual(card.discoverState({...buyer,enrichments:[buyer.enrichments[0],{...buyer.enrichments[1],label:'published on a public page'},buyer.enrichments[2]]}),'ready_email')
})
test('an unconfirmed-timing review state blocks READY (#2198: Ready needs a date), and so does unverified buyer proof',()=>{
 assert.notEqual(card.discoverState({...buyer,review_reason:'event_timing_unconfirmed'}),'ready_email')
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
test('a matched LinkedIn profile remains a manual action outside Ready',()=>{
 const linked={...buyer,enrichments:[buyer.enrichments[0],{connector:'discover',kind:'linkedin',value:'https://linkedin.com/in/dana-ruiz',source_url:'https://buyer.example/team'}]}
 assert.equal(card.discoverState(linked),'ready_linkedin')
 assert.equal(card.discoverReady(card.discoverState(linked)),false)
 assert.equal(card.discoverHeat(linked),null)
 assert.equal(card.discoverContactChannel(linked),'linkedin')
 assert.equal(card.discoverApprove(linked).ok,false)
 assert.equal(card.discoverContact(linked)?.email,null)
 assert.equal(card.discoverCounts(['ready_linkedin']).ready,0)
 for(const bad of [{...linked,review_reason:'competitor'},{...linked,why:'',signal:''},{...linked,quarantined_at:1},{...linked,enrichments:[]}])assert.equal(card.discoverReady(card.discoverState(bad)),false)
 // #2198: a LinkedIn-ready buyer needs the dated reason too
 const undated={...linked,event_date:null,date_status:'undated'}
 assert.equal(card.discoverState(undated),'research')
 assert.equal(card.discoverContactChannel(undated),null)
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
