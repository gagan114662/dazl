import test from 'node:test'
import assert from 'node:assert/strict'
import type {CheckedLead} from '../lib/discover/check.ts'
const {researchBuyer,runResearchPool}=await import('../lib/search/buyer-research-agent.ts').catch(()=>({researchBuyer:undefined,runResearchPool:undefined}))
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
   assert.match(prompt,/verbatim|literal|quoted/i,'a failed proof check must feed back to the agent')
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
