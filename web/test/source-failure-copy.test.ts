import test from 'node:test'
import assert from 'node:assert/strict'
import {searchFailureMessage} from '../lib/scan/source-error-copy.ts'
test('all free sources unavailable gives a plain, honest message rather than an internal code',()=>{
 const s=searchFailureMessage('search_sources_unavailable')
 assert.equal(typeof s,'string')
 assert.match(s!,/All.*sources.*unavailable/i)
 assert.match(s!,/No leads were saved/i)
 assert.doesNotMatch(s!,/search_sources_unavailable|source_error/)
 assert.equal(searchFailureMessage('unknown'),null)
})
