import test from 'node:test'
import assert from 'node:assert/strict'
import { hotSignalKind, hotSignalQueries, hotSignalWithinWindow } from '../lib/search/hot-signals.ts'
const now=new Date('2026-12-11T12:00:00Z')
test('hiring and funding queries precede role and launch signals for every business',()=>{
 const queries=hotSignalQueries('Example Organisation','Berlin',now)
 assert.match(queries[0],/hiring|job/);assert.match(queries[1],/funding|raised/)
 assert.match(queries[2],/appointed|joined/);assert.match(queries[3],/location|launch/)
 for(const q of queries)assert.ok(q.includes('Example Organisation')&&q.includes('2026'))
})
test('public event text identifies hiring, funding, new role and launch signals',()=>{
 assert.equal(hotSignalKind('The company is hiring an operations manager'),'hiring')
 assert.equal(hotSignalKind('The company raised $10 million in Series A funding'),'funding')
 assert.equal(hotSignalKind('Dana Ruiz was appointed Chief Operating Officer'),'new_role')
 assert.equal(hotSignalKind('The company announced a new location in Berlin'),'launch')
})
test('a new decision-maker role must be under ninety days, with no future or missing dates',()=>{
 assert.equal(hotSignalWithinWindow('new_role','2026-11-20',now),true)
 assert.equal(hotSignalWithinWindow('new_role','2026-09-01',now),false)
 assert.equal(hotSignalWithinWindow('new_role','2027-01-01',now),false)
 assert.equal(hotSignalWithinWindow('new_role',null,now),false)
})
