import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyDiscoveredBuyers } from '../lib/search/hermes-verify.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

const url='https://buyer.example/about'
const profile={url:'https://www.linkedin.com/in/dana-ruiz',title:'Dana Ruiz - Office Manager - Buyer Offices',text:null,page_age:null}
const quote='Runs weekly catered breakfasts for forty office staff.'
const page={url,title:'Buyer Offices team',text:'Buyer Offices. Dana Ruiz, Office Manager. '+quote,page_age:null}
const buyer={company:'Buyer Offices',domain:'buyer.example',person:'Dana Ruiz',title:'Office Manager',person_source_url:url,email:null,email_source_url:null,linkedin_url:null,signal:quote,why:quote,evidence_url:url,evidence_quote:quote,confidence:'medium',proof:'confirmed',proof_read_by:'dazl',signal_seen:true,quote_on_page:true,claim_lacks:[],date:null,date_source:null,date_on_page:false} as unknown as CheckedLead
const answer={company:'Buyer Offices',domain:'buyer.example',person:'Dana Ruiz',title:'Office Manager',person_source_url:url,email:null,email_source_url:null,evidence_url:url,evidence_quote:quote,signal:quote,why:quote,date:null}
test('LinkedIn does not stop research for the work email required by READY',async()=>{
 const queries:string[]=[]
 await verifyDiscoveredBuyers([buyer],'Oakville','Office catering',{
  search:async qs=>{queries.push(...qs);return [profile]},read:async u=>u===url?page:null,extract:async()=>answer
 })
 assert.ok(queries.some(q=>/work email|staff directory.*email/i.test(q)),'a named LinkedIn contact still needs work-email research')
})
test('the first verified buyer is published before the next buyer finishes',async()=>{
 let published!:()=>void;const firstPublished=new Promise<void>(r=>{published=r})
 let release!:()=>void;const blocked=new Promise<void>(r=>{release=r})
 const progress:CheckedLead[]=[];let finished=false
 const pipeline=verifyDiscoveredBuyers([buyer,{...buyer,evidence_url:'https://second.example/about'}],'Oakville','Office catering',{
  search:async()=>[],read:async u=>{if(u==='https://second.example/about'){await blocked;return null}return u===url?page:null},extract:async()=>answer,
  onLeadVerified:async l=>{progress.push(l);published()}
 }).then(()=>{finished=true})
 await firstPublished
 assert.equal(progress.length,1);assert.equal(finished,false)
 release();await pipeline
})
test('a failed incremental save stops later publications instead of silently losing results',async()=>{
 let saved=0
 await assert.rejects(verifyDiscoveredBuyers([buyer,buyer],'Oakville','Office catering',{
  search:async()=>[],read:async u=>u===url?page:null,extract:async()=>answer,
  onLeadVerified:async()=>{saved++;throw new Error('ownership_lost')}
 }),/ownership_lost/)
 assert.equal(saved,1)
})
test('unreadable companies still publish a saved explicit research failure',async()=>{
 const published:CheckedLead[]=[]
 await verifyDiscoveredBuyers([{...buyer,domain:null,person:null}],'Oakville','Office catering',{
  search:async()=>[],read:async()=>null,extract:async()=>{throw new Error('must_not_extract')},onLeadVerified:l=>{published.push(l)}
 })
 assert.equal(published.length,1)
 assert.equal(published[0].contact_research?.reason,'no_readable_source')
})
test('structured public contacts reach the research prompt and the saved record',async()=>{
 let sawRecord=false
 const structured={...page,text:'Buyer Offices. '+quote,structured_contacts:[{name:'Dana Ruiz',role:'Office Manager',email:'dana.ruiz@buyer.example',employer:'Buyer Offices'}]}
 const results=await verifyDiscoveredBuyers([{...buyer,person:null}],'Oakville','Office catering',{
  search:async()=>[],read:async u=>u===url?structured:null,
  extract:async prompt=>{sawRecord ||= prompt.includes('structured_contacts')&&prompt.includes('dana.ruiz@buyer.example');return {...answer,email:'dana.ruiz@buyer.example',email_source_url:url}}
 })
 assert.equal(sawRecord,true)
 assert.equal(results[0].email,'dana.ruiz@buyer.example')
 assert.equal(results[0].contact_research?.reason,'verified_work_email')
})
test('an unreadable-company save failure remains fatal, including unknown storage errors',async()=>{
 let saved=0
 await assert.rejects(verifyDiscoveredBuyers([buyer,buyer],'Oakville','Office catering',{
  search:async()=>[],read:async()=>null,extract:async()=>answer,onLeadVerified:()=>{saved++;throw new Error('disk_write_failed')}
 }),/disk_write_failed/)
 assert.equal(saved,1)
})
test('deep team records stay inside the verifier model input limit',async()=>{
 let maxBytes=0
 const pages=Array.from({length:6},(_,i)=>({...page,url:i?'https://buyer.example/team/'+i:url,text:page.text.repeat(150),structured_contacts:Array.from({length:100},()=>({name:'Dana Ruiz',role:'Office Manager',email:'dana.ruiz@buyer.example',employer:'Buyer Offices'}))}))
 await verifyDiscoveredBuyers([buyer],'Oakville','Office catering',{
  search:async()=>pages.slice(1),read:async u=>pages.find(p=>p.url===u)??null,
  extract:async prompt=>{maxBytes=Math.max(maxBytes,Buffer.byteLength(prompt,'utf8'));return answer}
 })
 assert.ok(maxBytes>0)
 assert.ok(maxBytes<=31000,'team records must not exceed the 32000-byte analysis contract')
})
test('the research limit counts completed distinct buyers, never unprocessed input claims',async()=>{
 let saved=0
 await verifyDiscoveredBuyers([buyer,buyer],'Oakville','Office catering',{
  stopAfterRealCompanies:1,search:async()=>[],read:async u=>u===url?page:null,extract:async()=>answer,onLeadVerified:()=>{saved++}
 })
 assert.equal(saved,1)
})
test('#2249 no fallback research starts when the remaining company allowance is zero',async()=>{
 const work:string[]=[]
 const result=await verifyDiscoveredBuyers([buyer,buyer],'Oakville','Office catering',{
  stopAfterRealCompanies:0,
  read:async()=>{work.push('read');return page},
  search:async()=>{work.push('search');return []},
  extract:async()=>{work.push('extract');return answer},
  onLeadVerified:()=>{work.push('publish')},
 })
 assert.deepEqual(work,[])
 assert.deepEqual(result,[buyer,buyer])
})
