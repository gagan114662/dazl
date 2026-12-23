import test from 'node:test'
import assert from 'node:assert/strict'
import { buyerNavigation, htmlToText } from '../lib/scan/fetch-page.ts'
import { seenPage } from '../lib/search/hermes-search.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import type { CheckedLead } from '../lib/discover/check.ts'

// #2251: public French anchor shape and anonymised team wording from localized-buyer-contacts-2251.
const home='https://nordwind.example/', target='https://nordwind.example/p/243#equipe'
const proof='Nordwind Atelier is opening a second studio.'
const seed={company:'Nordwind Atelier',domain:'nordwind.example',person:null,title:null,email:null,signal:proof,why:proof,evidence_url:home,proof:'listed',confidence:'medium'} as CheckedLead
const record={company:'Nordwind Atelier',domain:'nordwind.example',person:'Jörg Müller',title:'Geschäftsführer',person_source_url:target,email:'joerg.mueller@nordwind.example',email_source_url:target,evidence_url:home,evidence_quote:proof,signal:proof,why:proof,competitive_relation:'end_buyer',status:'complete'}

const html=`<a href="/p/243#equipe">Notre équipe</a><a href="/p/243#other">Notre équipe</a>
<a href="/p/44">Read more</a><a href="/p/45"><img alt="Team" title="Team"></a>
<a href="https://elsewhere.example/p/3">Meet the team</a><a href="/mentions-legales">Mentions légales</a>
<a href="/about">About us</a>`

test('#2251 visible labels supply same-site hints, not attributes or generic text',()=>{
 const nav=buyerNavigation(html,home)
 assert.deepEqual(nav.navigation_hints,[{url:target,kind:0},{url:'https://nordwind.example/p/243#other',kind:0},{url:'https://nordwind.example/mentions-legales',kind:1},{url:'https://nordwind.example/about',kind:2}])
 assert.ok(!nav.navigation_links.includes('https://elsewhere.example/p/3'))
 assert.ok(!nav.navigation_hints.some(h=>h.url.endsWith('/p/44')||h.url.endsWith('/p/45')))
})

async function run(markup:string,teamText:string,answer=record){
 const reads:string[]=[]
 const nav=buyerNavigation(markup,home)
 const page=seenPage(home,{...htmlToText(`<title>Nordwind Atelier</title><p>${proof}</p>`),...nav,retrievedAt:1})
 const result=await researchBuyer(seed,{location:'',offer:'Studio supplies',roles:['Geschäftsführer']},{
  search:async()=>[],mx:async()=>true,publish:()=>{},
  read:async u=>{reads.push(u);return u===home?page:u===target?{url:u,title:'Nordwind Atelier',page_age:null,text:teamText}:{url:u,title:'Nordwind Atelier',page_age:null,text:'Nordwind Atelier.'}},
  ask:async()=>({action:'finish',record:answer}),
 })
 return {reads,result}
}

test('#2251 labelled team destination is read once before legal and about, within three reads',async()=>{
 const {reads}=await run(html,'Nordwind Atelier. Jörg Müller, Geschäftsführer. joerg.mueller@nordwind.example.')
 assert.deepEqual(reads.slice(0,4),[home,target,'https://nordwind.example/mentions-legales','https://nordwind.example/about'])
 assert.ok(!reads.includes('https://nordwind.example/p/243#other'))
})

test('#2251 a generic label does not promote an opaque destination to the sweep',async()=>{
 const {reads}=await run('<a href="/p/243#equipe">Read more</a>','Nordwind Atelier. Jörg Müller, Geschäftsführer. joerg.mueller@nordwind.example.')
 assert.ok(!reads.includes(target))
})

test('#2251 reading a labelled page does not itself prove a shared, guessed or colleague address',async()=>{
 for(const body of [
  'Nordwind Atelier. Jörg Müller, Geschäftsführer. kontakt@nordwind.example.',
  'Nordwind Atelier. Jörg Müller, Geschäftsführer.',
  'Nordwind Atelier. Jörg Müller, Geschäftsführer. Eva Klein, Büroleitung. eva.klein@nordwind.example.',
 ]){
  const {result}=await run('<a href="/p/243#equipe">Notre équipe</a>',body)
  assert.equal(result.email,null)
 }
})

test('#2251 the verifier requires employer and printed individual address after the hinted read',async()=>{
 const markup='<a href="/p/243#equipe">Notre équipe</a>'
 const positive=await run(markup,'Nordwind Atelier. Jörg Müller, Geschäftsführer. joerg.mueller@nordwind.example.')
 assert.equal(positive.result.email,'joerg.mueller@nordwind.example')
 const other=await run(markup,'Other Atelier. Jörg Müller, Geschäftsführer. joerg.mueller@other.example.',{...record,domain:'other.example',email:'joerg.mueller@other.example'})
 assert.equal(other.result.email,null)
})
