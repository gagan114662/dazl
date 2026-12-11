import test from 'node:test'
import assert from 'node:assert/strict'
import {eventDateBound} from '../lib/scan/event-date-binding.ts'
for(const noun of ['building','premises','headquarters'])test('a company-owned place modifier does not invent another event subject: '+noun,()=>{
 const quote=`Rivergate Offices invites cleaning proposals for its Toronto ${noun} on December 4, 2026.`
 assert.equal(eventDateBound('2026-12-04',quote,quote,'Rivergate Offices').bound,true)
})
for(const split of [' while ','. ','; '])test('an owned-building mention cannot borrow another company date: '+JSON.stringify(split),()=>{
 const quote='Rivergate Offices describes its Toronto building'+split+'OtherCo opened a factory on December 4, 2026.'
 assert.equal(eventDateBound('2026-12-04',quote,quote,'Rivergate Offices').bound,false)
})
test('a publication date still cannot date an owned-building request',()=>{
 const quote='Published December 4, 2026: Rivergate Offices invites proposals for its Toronto building.'
 assert.equal(eventDateBound('2026-12-04',quote,quote,'Rivergate Offices').bound,false)
})
