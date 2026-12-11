// Owner decision 2026-12-11: a person whose own-name email is printed on the company's own website is a contact even when no page
// prints a job title for them. The title stays blank ("contact found, role not confirmed"). Shared inboxes and guessed addresses never count.
import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyContact, type Enriched } from '../lib/discover/enrich.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
const site='https://harbourhr.example/contact'
const lead={company:'Harbour HR',domain:null,person:null} as unknown as Parameters<typeof verifyContact>[0]
const page=(text:string,url=site):SeenPage=>({url,title:'Harbour HR',text,page_age:null})
const body='Harbour HR. 407 Shore Rd, Oakville. samina.sial@harbourhr.example'
const candidate=(o:Partial<Enriched>={}):Enriched=>({domain:'harbourhr.example',person:'Samina Sial',title:'Owner',person_source_url:site,linkedin_url:null,email:'samina.sial@harbourhr.example',email_source_url:site,...o})
const seen=(...pages:SeenPage[])=>new Map(pages.map(p=>[p.url,p]))
test('an own-name email printed on the company site makes a contact with the role left blank',()=>{
 const got=verifyContact(lead,candidate(),seen(page(body)))
 assert.equal(got.person,'Samina Sial');assert.equal(got.email,'samina.sial@harbourhr.example');assert.equal(got.email_source_url,site)
 assert.equal(got.title,null,'a title no page prints is never kept');assert.equal(got.person_source_url,site);assert.equal(got.linkedin_url,null)
 const initial=verifyContact(lead,candidate({email:'ssial@harbourhr.example'}),seen(page(body.replace('samina.sial@','ssial@'))))
 assert.equal(initial.person,'Samina Sial');assert.equal(initial.email,'ssial@harbourhr.example')
})
test('shared inboxes, guessed addresses, other sites, other domains and other people are still refused',()=>{
 const refused:Array<[string,Enriched,SeenPage[]]>=[
  ['shared inbox',candidate({email:'info@harbourhr.example'}),[page(body.replace('samina.sial@','info@'))]],
  ['owner desk',candidate({email:'owner@harbourhr.example'}),[page(body.replace('samina.sial@','owner@'))]],
  ['guessed: not printed on the page',candidate(),[page('Harbour HR. 407 Shore Rd, Oakville.')]],
  ['printed only on a directory',candidate({email_source_url:'https://directory.example/harbour',person_source_url:'https://directory.example/harbour'}),[page('Harbour HR. Oakville.'),page(body,'https://directory.example/harbour')]],
  ['address on another domain',candidate({email:'samina.sial@gmail.com'}),[page(body.replace('@harbourhr.example','@gmail.com'))]],
  ['someone else\'s address',candidate({person:'Dana Ruiz'}),[page(body)]],
  ['first name only, surname unproven',candidate({email:'samina@harbourhr.example'}),[page(body.replace('samina.sial@','samina@'))]],
  ['not a person name',candidate({person:'Harbour Team',email:'harbour.team@harbourhr.example'}),[page(body.replace('samina.sial@','harbour.team@'))]],
 ]
 for(const [why,c,pages] of refused){const got=verifyContact(lead,c,seen(...pages));assert.equal(got.email,null,why);assert.equal(got.person,null,why)}
})
test('a first-name address counts when the company site itself prints the full name',()=>{
 const got=verifyContact(lead,candidate({email:'samina@harbourhr.example'}),seen(page('Harbour HR. Samina Sial. samina@harbourhr.example')))
 assert.equal(got.person,'Samina Sial');assert.equal(got.email,'samina@harbourhr.example');assert.equal(got.title,null)
})
test('a printed title still wins: the blank-role route never erases a verified role',()=>{
 const got=verifyContact(lead,candidate(),seen(page('Harbour HR. Samina Sial, Owner. samina.sial@harbourhr.example')))
 assert.equal(got.title,'Owner');assert.equal(got.email,'samina.sial@harbourhr.example')
})
