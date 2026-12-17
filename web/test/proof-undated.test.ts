import test from 'node:test'
import assert from 'node:assert/strict'
import { undatedProofProspects } from '../lib/scan/proof-undated.ts'
test('named undated research remains visible separately without becoming READY',()=>{
 const good={id:'a',company:'Lumen Properties',name:'Avery Lane',date_status:'undated',event_date:null,quarantined_at:null}
 assert.deepEqual(undatedProofProspects([good,good,{...good,id:'b',name:''},{...good,id:'c',date_status:'verified',event_date:'2026-12-01'},{...good,id:'d',quarantined_at:1},{...good,id:'e',date_status:'unverified'}]),[good,{...good,id:'b',name:''}])
})
