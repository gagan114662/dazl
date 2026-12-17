import test from 'node:test'
import assert from 'node:assert/strict'
import { collectBuyerEvidence } from '../lib/search/buyer-evidence-pool.ts'
test('buyer evidence is not silently truncated to the old thirty-six-page sample',()=>{
 const queries=['offices','venues','schools','property managers','employers']
 const data=Object.fromEntries(queries.map((q,i)=>[q,Array.from({length:20},(_,j)=>({url:`https://buyer-${i}-${j}.example/contact`,title:`Buyer ${i}-${j}`,snippet:'Public business operations and contacts'}))]))
 const pool=collectBuyerEvidence(queries,data)
 assert.equal(pool.size,100)
 assert.ok(pool.has('https://buyer-4-19.example/contact'))
})
test('retrieval remains bounded, deduplicated and rejects unsafe source URLs',()=>{
 const row={url:'https://buyer.example/contact',title:'Buyer',snippet:'Operations'}
 const pool=collectBuyerEvidence(['a','b'],{a:[row,{...row,url:'javascript:alert(1)'},{...row,url:'https://user:secret@private.example/'}],b:[row]},2)
 assert.equal(pool.size,1)
})
