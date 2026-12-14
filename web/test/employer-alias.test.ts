// A company is often listed under one name ("Rock Star Brokerage") while its people write another on LinkedIn ("Rock Star Real
// Estate Inc."). The two are one company when the company's own website prints the other name, or when both names are the same
// once legal forms and kind-of-business words are taken off. Anything looser would lend a contact to the wrong company.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pickSeenProfile, verifiedCompanyNames } from '../lib/discover/enrich.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
const li=(title:string,slug='soanya-rajabi-1'):SeenPage=>({url:'https://ca.linkedin.com/in/'+slug,title,text:'',page_age:null} as SeenPage)
const own=(text:string,domain='rockstarbrokerage.example'):SeenPage=>({url:'https://'+domain+'/contact-us/',title:'Contact',text,page_age:null})
const map=(...p:SeenPage[])=>new Map(p.map(x=>[x.url,x]))
const match=(company:string,domain:string|null,seen:Map<string,SeenPage>,person='Soanya Rajabi')=>verifiedCompanyNames(company,domain,seen).map(n=>pickSeenProfile(person,n,seen)).find(Boolean)??null
test('the same name without legal forms and kind-of-business words is the same employer',()=>{
 assert.ok(match('Rock Star Brokerage',null,map(li('Soanya Rajabi - Rock Star Real Estate Inc. | LinkedIn'))))
 assert.ok(match('Harbour Light Realty Ltd.',null,map(li('Soanya Rajabi - Office Manager - Harbour Light Group'))))
})
test('a name the company\'s own website prints is the same employer',()=>{
 const seen=map(li('Soanya Rajabi - Maple Crest Hospitality | LinkedIn'),own('Maple Crest Banquet Hall is operated by Maple Crest Hospitality in Oakville.','haltonbanquet.example'))
 assert.equal(match('Maple Crest Banquet Hall','haltonbanquet.example',seen),'https://ca.linkedin.com/in/soanya-rajabi-1')
 assert.equal(match('Maple Crest Banquet Hall',null,seen),null,'not before the website is the company\'s own')
 assert.equal(match('Maple Crest Banquet Hall','haltonbanquet.example',map(li('Soanya Rajabi - Maple Crest Hospitality | LinkedIn'),{...own('Maple Crest Hospitality','directory.example')})),null,'another site printing it proves nothing')
})
test('a different company, a one-word remainder, a role and a different person never match',()=>{
 assert.equal(match('Rock Star Brokerage',null,map(li('Soanya Rajabi - Rock Star Fitness | LinkedIn'))),null)
 assert.equal(match('Rock Star Brokerage',null,map(li('Soanya Rajabi - Rock Solid Real Estate | LinkedIn'))),null)
 assert.equal(match('Oakville Realty Ltd. Brokerage',null,map(li('Soanya Rajabi - Oakville Real Estate Group | LinkedIn'))),null,'one remaining word (a place) says too little')
 assert.equal(match('Rock Star Brokerage',null,map(li('Dana Ruiz - Rock Star Real Estate Inc. | LinkedIn'))),null)
 const seen=map(li('Soanya Rajabi - Front Desk Manager | LinkedIn'),own('Our Front Desk Manager will greet you.'))
 assert.equal(match('Rock Star Brokerage','rockstarbrokerage.example',seen),null,'a job title printed on the site is not an employer name')
 assert.equal(match('Rock Star Brokerage',null,map(li('Soanya Rajabi - formerly Rock Star Real Estate Inc. | LinkedIn'))),null)
 assert.equal(match('Halton District School Board','hdsb.example',map(li('Soanya Rajabi - Buyer at Halton District ...'),own('Halton District School Board purchasing.','hdsb.example'))),null,'a title cut short is not an employer name')
})
