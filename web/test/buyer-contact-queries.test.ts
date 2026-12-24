import test from 'node:test'
import assert from 'node:assert/strict'
import * as contact from '../lib/search/buyer-contact-queries.ts'
import {nameBound} from '../lib/outreach/generic-inbox.ts'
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
test('an unknown buyer name is researched through observed employer-and-role LinkedIn profiles',()=>{
 const queries=contact.buyerContactQueries('Buyer Offices','buyer.example',null,['Facilities Manager'])
 assert.ok(queries.some(q=>q.includes('site:linkedin.com/in')&&q.includes('Buyer Offices')&&q.includes('Facilities Manager')))
})
// #2670: most named people in the issue's own dental search are printed "Dr. <first> <last>", and the search asked only for dr@.
// Every address asked for must be one the research keeps for that person (nameBound), or a page printing it is found for nothing.
test('a name printed with a title is asked for by its own first name, and as printed with the title',()=>{
 const addresses=(person:string)=>contact.buyerContactQueries('Lakeshore Family Clinic','lakeshoreclinic.example',person,['Office Manager'])
  .filter(q=>q.includes('@')).flatMap(q=>[...q.matchAll(/"([^"@]+)@lakeshoreclinic\.example"/g)].map(m=>m[1]!))
 assert.deepEqual(addresses('Dr. Amira Haddad'),['amira.haddad','ahaddad','amirahaddad','amira','dr.haddad','drhaddad'])
 assert.deepEqual(addresses('Prof. Dr. Amira Haddad'),['amira.haddad','ahaddad','amirahaddad','amira','prof.haddad','profhaddad'])
 assert.deepEqual(addresses('Dr. Haddad'),['dr.haddad','drhaddad'])
 assert.deepEqual(addresses('Dana María Ruiz'),['dana.ruiz','druiz','danaruiz','dana'])
 for(const person of ['Dr. Amira Haddad','Prof. Dr. Amira Haddad','Dr. Haddad','Dana María Ruiz'])
  for(const local of addresses(person))assert.ok(nameBound(local,person),`${local}@ is not kept for ${person}`)
})
