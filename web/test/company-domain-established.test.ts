// The company's own website is established when a page that was READ on that site names the company. The classifier's wording of
// the name often differs from the site's (legal suffix, a bracketed note, an abbreviation used as the domain): that must not cost
// a verified person their contact, and a site that never names the company must still be refused.
import test from 'node:test'
import assert from 'node:assert/strict'
import { verifyContact, type Enriched } from '../lib/discover/enrich.ts'
import type { SeenPage } from '../lib/discover/agent.ts'
const lead=(company:string)=>({company,domain:null,person:null} as unknown as Parameters<typeof verifyContact>[0])
const page=(url:string,text:string|null,title='Home'):SeenPage=>({url,title,text,page_age:null})
const seen=(...pages:SeenPage[])=>new Map(pages.map(p=>[p.url,p]))
const cand=(domain:string):Enriched=>({domain,person:null,title:null,person_source_url:null,linkedin_url:null,email:null,email_source_url:null})
const domain=(company:string,d:string,...pages:SeenPage[])=>verifyContact(lead(company),cand(d),seen(...pages)).domain
test('a site that names the company in its own wording is the company\'s site',()=>{
 assert.equal(domain('Tarrison Products','tarrison.example',page('https://tarrison.example/contact','Tarrison Products Ltd. Oakville, Canada. Call us.')),'tarrison.example')
 assert.equal(domain('Klca','klca.example',page('https://klca.example/','KLCA CPA Professional Corporation, Oakville.')),'klca.example')
 assert.equal(domain('PCL Constructors Canada Inc.','pcl.example',page('https://pcl.example/about','PCL Constructors Canada builds across the country.')),'pcl.example','the legal suffix is not required')
 assert.equal(domain('PCL Constructors Canada Inc.','pcl.example',page('https://pcl.example/about','PCL Constructors is a group of independent construction companies in Canada.')),null,'the name\'s words scattered over a page are not the name')
 assert.equal(domain('RE/MAX Realty Enterprises (Charlene De Silva brokerage)','remaxrealtyenterprises.example',page('https://remaxrealtyenterprises.example/team','RE/MAX Realty Enterprises Inc., Brokerage. Our agents.')),'remaxrealtyenterprises.example','a bracketed note the classifier added is not part of the name')
})
test('a site named after the company counts once one of its pages has been read, even if that page words the name differently',()=>{
 assert.equal(domain('Mosaic Events','mosaicevents.example',page('https://mosaicevents.example/team','Meet our planners. Stephanie Barkley, Founder.')),'mosaicevents.example')
 assert.equal(domain('The DNA Project','thednaproject.example',page('https://thednaproject.example/','Your entertainment partners since 2014.')),'thednaproject.example')
})
test('a site that does not name the company, was never read, or merely shares one common word is refused',()=>{
 assert.equal(domain('Mosaic Events','directory.example',page('https://directory.example/planners','A list of event planners in Oakville.')),null)
 assert.equal(domain('Mosaic Events','mosaicevents.example',page('https://mosaicevents.example/team',null)),null,'an unread page establishes nothing')
 assert.equal(domain('Oakville Realty','oakville.example',page('https://oakville.example/','Town services and council news.')),null,'the town\'s site is not the brokerage\'s')
 assert.equal(domain('Bell','bellflowers.example',page('https://bellflowers.example/','Fresh flowers daily.')),null)
 assert.equal(domain('Harbour HR Services','hr.example',page('https://hr.example/','Human resources news and services for professionals.')),null,'a name word is missing from the page and the domain is not the company\'s name')
})
