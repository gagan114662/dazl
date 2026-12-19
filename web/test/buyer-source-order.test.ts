import test from 'node:test'
import assert from 'node:assert/strict'
import {interleaveBuyerResults} from '../lib/search/buyer-source-order.ts'
test('contact lookup cannot use every read slot before the dated-proof query gets one',()=>{
 const team=Array.from({length:12},(_,i)=>({title:'Team '+i,url:'https://fixture.example/team/'+i,snippet:'Team'}))
 const dated={title:'Dated expansion',url:'https://fixture.example/news',snippet:'Dated expansion'}
 const got=interleaveBuyerResults(['team','news'],{team,news:[dated]},5)
 assert.ok(got.some(x=>x.url===dated.url));assert.equal(got.length,5)
})

test('the date hint respects the requested role, local wording, ambiguity and recency', async()=>{
 const {datedVacancy}=await import('../lib/search/buyer-source-order.ts')
 const {vacancyHints}=await import('../lib/search/vacancy-hints.ts')
 const now=new Date('2026-12-18T12:00:00Z')
 const english=vacancyHints('Companies hiring a dental receptionist, excluding office managers')
 const french=vacancyHints('Entreprises qui recrutent un directeur commercial')
 const check=(title:string,snippet:string,hints=english)=>datedVacancy({url:'https://fixture.example/',title,snippet,date:'2026-12-16'},hints.match,now)
 assert.ok(check('Dental receptionist','Posted on December 16, 2026'))
 assert.ok(check('Directeur commercial','2026-12-17',french))
 assert.equal(check('Office manager','2026-12-16'),false)
 assert.equal(check('Dental receptionist',''),false)
 assert.equal(check('Dental receptionist','01/02/2026'),false)
 assert.equal(check('Dental receptionist','2018-09-01'),false)
 assert.equal(check('Dental receptionist','2027-01-01'),false)
 assert.equal(check('Dental receptionist','2026-12-17 or 2026-12-15'),false)
 assert.equal(check('Dental receptionist','Unrelated '.repeat(30)+'2026-12-15'),false)
})
