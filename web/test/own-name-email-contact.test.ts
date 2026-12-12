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

// Owner decision 2026-12-12: a named person whose direct address the company's own page prints right beside their name is a
// contact, even when the address does not spell their name. The role stays blank. A shared inbox, or an address that merely
// stands elsewhere on the page, is not theirs.
test('a direct address printed beside the person\'s name on the company\'s own page makes a contact, role left blank',()=>{
 const text='Harbour HR. Contact Samina Sial: sunny@harbourhr.example. 407 Shore Rd, Oakville.'
 const got=verifyContact(lead,candidate({email:'sunny@harbourhr.example'}),seen(page(text)))
 assert.equal(got.person,'Samina Sial');assert.equal(got.email,'sunny@harbourhr.example');assert.equal(got.title,null)
})
test('beside the name still refuses a shared inbox, an address elsewhere on the page, a neighbour\'s address and another site',()=>{
 const far='Harbour HR. Samina Sial leads the Oakville office. '+'We help employers hire well. '.repeat(20)+'Billing questions: sunny@harbourhr.example.'
 const cases:Array<[string,Enriched,SeenPage[]]>=[
  ['shared inbox',candidate({email:'info@harbourhr.example'}),[page('Contact Samina Sial: info@harbourhr.example.')]],
  ['address far from the name',candidate({email:'sunny@harbourhr.example'}),[page(far)]],
  ['two addresses beside the name',candidate({email:'sunny@harbourhr.example'}),[page('Samina Sial, Dana Ruiz: sunny@harbourhr.example, dr@harbourhr.example')]],
  ['printed on a directory',candidate({email:'sunny@harbourhr.example',email_source_url:'https://directory.example/h',person_source_url:'https://directory.example/h'}),[page('Harbour HR.'),page('Harbour HR. Contact Samina Sial: sunny@harbourhr.example.','https://directory.example/h')]],
 ]
 for(const [why,c,pages] of cases){const got=verifyContact(lead,c,seen(...pages));assert.equal(got.email,null,why)}
})

// The company's own page sometimes prints a person's address on another business domain (a franchise's, the person's own
// practice). Printed right beside their name there, it is their work address. A consumer mailbox never is.
test('an address on another business domain counts when the company\'s own page prints it beside the person\'s name',()=>{
 const text='Harbour HR. Samina Sial, Owner. samina@saminasial.example. 407 Shore Rd, Oakville.'
 const got=verifyContact(lead,candidate({email:'samina@saminasial.example'}),seen(page(text)))
 assert.equal(got.person,'Samina Sial');assert.equal(got.email,'samina@saminasial.example')
 const refused:Array<[string,Enriched,string]>=[
  ['a consumer mailbox',candidate({email:'samina.sial@gmail.com'}),text.replace('samina@saminasial.example','samina.sial@gmail.com')],
  ['not beside the name',candidate({email:'samina@saminasial.example'}),'Harbour HR. Samina Sial, Owner. '+'Our story continues over many years of service to Oakville employers. '.repeat(6)+'samina@saminasial.example'],
  ['a shared inbox on the other domain',candidate({email:'info@saminasial.example'}),text.replace('samina@','info@')],
  ['two addresses beside the name and this one does not spell it',candidate({email:'office7@franchise.example'}),'Harbour HR. Samina Sial, Owner. office7@franchise.example desk9@franchise.example'],
 ]
 for(const [why,c,t] of refused)assert.equal(verifyContact(lead,c,seen(page(t))).email,null,why)
})

// A team page puts a biography between a person's name and their address. Inside that person's own block the address is theirs
// when it is the first address after the name and spells their name.
test('a verified person\'s address after their biography counts; another card\'s address, a far one, or one that does not spell the name does not',()=>{
 const sentence='She has advised Oakville employers on hiring and workplace policy for many years. '
 const card=(bio:string,address:string)=>'Harbour HR. Samina Sial, Owner. '+bio+'TEL (289) 555-0100 MAIL '+address+' View profile. Dana Ruiz, Office Manager. MAIL dana@harbourhr.example'
 const got=verifyContact(lead,candidate({email:'samina@harbourhr.example'}),seen(page(card(sentence.repeat(4),'samina@harbourhr.example'))))
 assert.equal(got.person,'Samina Sial');assert.equal(got.title,'Owner');assert.equal(got.email,'samina@harbourhr.example')
 const refused:Array<[string,Enriched,string]>=[
  ['the next card\'s address',candidate({email:'dana@harbourhr.example'}),card(sentence.repeat(4),'samina@harbourhr.example')],
  ['an address that does not spell her name',candidate({email:'office7@harbourhr.example'}),card(sentence.repeat(4),'office7@harbourhr.example')],
  ['further than a card is long',candidate({email:'samina@harbourhr.example'}),card(sentence.repeat(20),'samina@harbourhr.example')],
  ['another address stands in between',candidate({email:'samina@harbourhr.example'}),card(sentence.repeat(3)+'Assistant: alex@harbourhr.example. ','samina@harbourhr.example')],
 ]
 for(const [why,c,t] of refused)assert.equal(verifyContact(lead,c,seen(page(t))).email,null,why)
})
