import assert from 'node:assert/strict'
import test from 'node:test'
import { whyNow, HIRING_UNPROVEN } from '../lib/scan/why-now.ts'
import { atsPosting } from '../lib/discover/ats-posting-url.ts'
const base = {signal:'Funding announcement',source_url:'https://vendor.example/news/funding',event_date:null,score:65,fit:4,intent:3}
test('confirmed board root must not erase missing-posting warning', () => {
 for (const kind of ['hiring','hiring-role']) {
  const lead = {...base,enrichments:[{kind,value:'Three open roles confirmed',source_url:'https://boards.greenhouse.io/examplevendor'}]}
  assert.deepEqual(whyNow(lead,'SaaS companies that are hiring').missing,[HIRING_UNPROVEN])
 }
})
test('unsupported EU Greenhouse posting must not count as readable posting',()=>{
 const url='https://job-boards.eu.greenhouse.io/examplevendor/jobs/4012345'
 assert.equal(atsPosting(url),null)
 assert.deepEqual(whyNow({...base,source_url:url},'SaaS companies that are hiring').missing,[HIRING_UNPROVEN])
})
test('supported individual posting remains positive control',()=>{
 assert.deepEqual(whyNow({...base,enrichments:[{kind:'hiring',value:'Account Executive',source_url:'https://boards.greenhouse.io/examplevendor/jobs/4012345'}]},'SaaS companies that are hiring').missing,[])
})
