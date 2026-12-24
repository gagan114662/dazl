import test from 'node:test'
import assert from 'node:assert/strict'
import { buyerNavigation, htmlToText } from '../lib/scan/fetch-page.ts'
import { seenPage } from '../lib/search/hermes-search.ts'
import { researchBuyer } from '../lib/search/buyer-research-agent.ts'
import type { CheckedLead } from '../lib/discover/check.ts'
import { publicDns } from './helpers/public-dns.ts'

publicDns()

// #2251: public French anchor shape and anonymised team wording; all identities are fictional.
const home='https://example-atelier.example/', target='https://example-atelier.example/p/243#equipe'
const proof='Example Atelier is opening a second studio.'
const seed={company:'Example Atelier',domain:'example-atelier.example',person:null,title:null,email:null,signal:proof,why:proof,evidence_url:home,proof:'listed',confidence:'medium'} as CheckedLead
const record={company:'Example Atelier',domain:'example-atelier.example',person:'Arden Example',title:'Geschäftsführer',person_source_url:target,email:'arden.example@example-atelier.example',email_source_url:target,evidence_url:home,evidence_quote:proof,signal:proof,why:proof,competitive_relation:'end_buyer',status:'complete'}

const html=`<a href="/p/243#equipe">Notre équipe</a><a href="/p/243#other">Notre équipe</a>
<a href="/p/44">Read more</a><a href="/p/45"><img alt="Team" title="Team"></a>
<a href="https://elsewhere.example/p/3">Meet the team</a><a href="/mentions-legales">Mentions légales</a>
<a href="/about">About us</a>`

test('#2251 visible labels supply same-site hints, not attributes or generic text',()=>{
 const nav=buyerNavigation(html,home)
 assert.deepEqual(nav.navigation_hints,[{url:target,kind:0},{url:'https://example-atelier.example/p/243#other',kind:0},{url:'https://example-atelier.example/mentions-legales',kind:1},{url:'https://example-atelier.example/about',kind:2}])
 assert.ok(!nav.navigation_links.includes('https://elsewhere.example/p/3'))
 assert.ok(!nav.navigation_hints.some(h=>h.url.endsWith('/p/44')||h.url.endsWith('/p/45')))
})

test('#2251 a team, contact or about label with an arrow, caret or symbol gives the same hint as the plain label',()=>{
 const plain='<a href="/p/1">Our team</a><a href="/p/2">About</a><a href="/p/3">Contact us</a><a href="/p/4">Meet the team</a><a href="/p/5">Read more</a>'
 const marked='<a href="/p/1">Our team →</a><a href="/p/2">About ▾</a><a href="/p/3">Contact us ›</a><a href="/p/4">» Meet the team</a><a href="/p/5">Read more →</a>'
 const expected=[{url:'https://example-atelier.example/p/1',kind:0},{url:'https://example-atelier.example/p/2',kind:2},{url:'https://example-atelier.example/p/3',kind:1},{url:'https://example-atelier.example/p/4',kind:0}]
 assert.deepEqual(buyerNavigation(plain,home).navigation_hints,expected)
 assert.deepEqual(buyerNavigation(marked,home).navigation_hints,expected)
})

test('#2251 hidden ancestor and hidden child text do not create visible-label hints',()=>{
 const markup='<nav hidden><a href="/p/243">Team</a></nav><a href="/p/244"><span hidden>Team</span></a><a href="/p/245"><span>Team</span></a>'
 const nav=buyerNavigation(markup,home)
 assert.deepEqual(nav.navigation_hints,[{url:'https://example-atelier.example/p/245',kind:0}])
})

test('#2251 responsive navigation is visible at its display breakpoint',()=>{
 const markup='<nav class="hidden md:flex"><a href="/p/243">Team</a></nav><nav class="d-none d-lg-flex"><a href="/p/244">Team</a></nav><nav class="hidden"><a href="/p/245">Team</a></nav><nav class="d-none"><a href="/p/246">Team</a></nav>'
 assert.deepEqual(buyerNavigation(markup,home).navigation_hints,[{url:'https://example-atelier.example/p/243',kind:0},{url:'https://example-atelier.example/p/244',kind:0}])
})

test('#2251 a full navigation-link list does not suppress later visible hints',()=>{
 const menu=Array.from({length:24},(_,i)=>`<a href="/news/story-${i}">News</a>`).join('')
 const nav=buyerNavigation(menu+'<a href="/p/243">Team</a>',home)
 assert.equal(nav.navigation_links.length,24)
 assert.deepEqual(nav.navigation_hints,[{url:'https://example-atelier.example/p/243',kind:0}])
})

async function run(markup:string,teamText:string,answer=record){
 const reads:string[]=[]
 const nav=buyerNavigation(markup,home)
 const page=seenPage(home,{...htmlToText(`<title>Example Atelier</title><p>${proof}</p>`),...nav,retrievedAt:1})
 const result=await researchBuyer(seed,{location:'',offer:'Studio supplies',roles:['Geschäftsführer']},{
  search:async()=>[],mx:async()=>true,publish:()=>{},
  read:async u=>{reads.push(u);return u===home?page:u===target?{url:u,title:'Example Atelier',page_age:null,text:teamText}:{url:u,title:'Example Atelier',page_age:null,text:'Example Atelier.'}},
  ask:async()=>({action:'finish',record:answer}),
 })
 return {reads,result}
}

test('#2251 labelled team destination is read once before legal and about, within three reads',async()=>{
 const {reads}=await run(html,'Example Atelier. Arden Example, Geschäftsführer. arden.example@example-atelier.example.')
 assert.deepEqual(reads.slice(0,4),[home,target,'https://example-atelier.example/mentions-legales','https://example-atelier.example/about'])
 assert.ok(!reads.includes('https://example-atelier.example/p/243#other'))
})

test('#2251 same-page fragments do not spend a sweep slot, but route fragments do',async()=>{
 const markup='<a href="#team">Team</a><a href="/#/team">Team</a><a href="/#/contact">Contact</a><a href="/p/243#equipe">Notre équipe</a><a href="/mentions-legales">Mentions légales</a>'
 const {reads}=await run(markup,'Example Atelier. Arden Example, Geschäftsführer. arden.example@example-atelier.example.')
 assert.deepEqual(reads.slice(0,4),[home,'https://example-atelier.example/#/team',target,'https://example-atelier.example/#/contact'])
 assert.ok(!reads.includes('https://example-atelier.example/#team'))
 const hashbang=await run('<a href="/#!/team">Team</a>','Example Atelier.')
 assert.ok(hashbang.reads.includes('https://example-atelier.example/#!/team'))
})

test('#2251 a generic label does not promote an opaque destination to the sweep',async()=>{
 const {reads}=await run('<a href="/p/243#equipe">Read more</a>','Example Atelier. Arden Example, Geschäftsführer. arden.example@example-atelier.example.')
 assert.ok(!reads.includes(target))
})

test('#2251 reading a labelled page does not itself prove a shared, guessed or colleague address',async()=>{
 for(const body of [
  'Example Atelier. Arden Example, Geschäftsführer. kontakt@example-atelier.example.',
  'Example Atelier. Arden Example, Geschäftsführer.',
  'Example Atelier. Arden Example, Geschäftsführer. Bela Example, Büroleitung. bela.example@example-atelier.example.',
 ]){
  const {reads,result}=await run('<a href="/p/243#equipe">Notre équipe</a>',body)
  assert.ok(reads.includes(target))
  assert.equal(result.email,null)
 }
})

test('#2251 the verifier requires employer and printed individual address after the hinted read',async()=>{
 const markup='<a href="/p/243#equipe">Notre équipe</a>'
 const positive=await run(markup,'Example Atelier. Arden Example, Geschäftsführer. arden.example@example-atelier.example.')
 assert.equal(positive.result.email,'arden.example@example-atelier.example')
 const other=await run(markup,'Arden Example, Geschäftsführer at Other Example Atelier. arden.example@other-atelier.example.',{...record,domain:'other-atelier.example',email:'arden.example@other-atelier.example'})
 assert.equal(other.result.email,null)
})
