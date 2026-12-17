import test from 'node:test'
import assert from 'node:assert/strict'
import {interleaveBuyerResults} from '../lib/search/buyer-source-order.ts'
test('contact lookup cannot use every read slot before the dated-proof query gets one',()=>{
 const team=Array.from({length:12},(_,i)=>({title:'Team '+i,url:'https://fixture.example/team/'+i,snippet:'Team'}))
 const dated={title:'Dated expansion',url:'https://fixture.example/news',snippet:'Dated expansion'}
 const got=interleaveBuyerResults(['team','news'],{team,news:[dated]},5)
 assert.ok(got.some(x=>x.url===dated.url));assert.equal(got.length,5)
})
