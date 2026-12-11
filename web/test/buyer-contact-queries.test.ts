import test from 'node:test'
import assert from 'node:assert/strict'
import * as contact from '../lib/search/buyer-contact-queries.ts'
test('email patterns are research queries, tied to the named buyer and company domain',()=>{
 const queries=contact.buyerContactQueries('Buyer Offices','buyer.example','Dana María Ruiz',['Office Manager'])
 assert.ok(queries.some(q=>q.includes('dana.ruiz@buyer.example')))
 assert.ok(queries.some(q=>q.includes('druiz@buyer.example')))
 assert.ok(queries.some(q=>q.includes('site:buyer.example')&&/team|staff|contact/.test(q)))
 assert.ok(queries.some(q=>q.includes('LinkedIn')&&q.includes('Dana María Ruiz')))
 assert.ok(queries.length<=5)
})
test('missing or unsafe identity does not produce invented addresses',()=>{
 for(const domain of [null,'','https://bad.example/path','evil.example OR hacked','127.0.0.1']){
  assert.ok(contact.buyerContactQueries('Buyer Offices',domain,null,['Facilities Manager']).every(q=>!q.includes('@')))
 }
 assert.ok(contact.buyerContactQueries('Buyer Offices','buyer.example',null,[]).every(q=>!q.includes('@')))
})
