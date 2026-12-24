import test from 'node:test'
import assert from 'node:assert/strict'
import {expandBuyerQueries,osmBuyerListings} from '../lib/search/free-buyer-lanes.ts'
test('expanded buyer discovery covers maps, named profiles, jobs, news and team pages',()=>{
 const qs=expandBuyerQueries(['existing buyer query'],['Corporate offices','Schools','Event venues'],'Harbour, Ontario, Canada',['Office manager','Owner'])
 for(const source of ['google.com/maps','linkedin.com/in','hiring','news','team'])assert.ok(qs.some(q=>q.includes(source)),source)
 assert.ok(qs.every(q=>q==='existing buyer query'||q.includes('Harbour, Ontario, Canada')))
 assert.ok(qs.length<=52)
})
test('OSM listings retain actual named organizations and observed website links, not unnamed buildings',async()=>{
 const urls:string[]=[]
 const result=await osmBuyerListings('Harbour, Ontario, Canada',['Offices','Schools'],undefined,async(input)=>{
  const url=String(input);urls.push(url)
  return new Response(JSON.stringify(url.includes('nominatim')?[{boundingbox:['43','43.2','-80','-79.8']}]:{elements:[{type:'node',id:123,tags:{name:'Lumen Properties',office:'company',website:'https://lumen.example/'}},{type:'way',id:124,tags:{office:'company'}}]}),{status:200})
 })
 assert.equal(urls.length,2)
 assert.equal(result.length,1);assert.equal(result[0].title,'Lumen Properties');assert.equal(result[0].url,'https://lumen.example/')
 assert.ok(result[0].snippet.includes('office'))
})
import {collectBuyerEvidence} from '../lib/search/buyer-evidence-pool.ts'
test('expanded searches can retain enough distinct sources to yield fifty real buyers',()=>{
 const rows=Array.from({length:220},(_,i)=>({title:'Business '+i,url:'https://buyer'+i+'.example/',snippet:'Corporate office'}))
 assert.equal(collectBuyerEvidence(['q'],{q:rows},300).size,220)
})
test('an unavailable Overpass source falls back without losing valid map listings',async()=>{
 let overpass=0
 const rows=await osmBuyerListings('Harbour West, Ontario, Canada',['Offices'],undefined,async(input)=>{
  if(String(input).includes('nominatim'))return new Response(JSON.stringify([{boundingbox:['43','43.2','-80','-79.8']}]))
  overpass++
  return overpass===1?new Response('unavailable',{status:503}):new Response(JSON.stringify({elements:[{type:'node',id:123,tags:{name:'Lumen Properties',office:'company'}}]}))
 })
 assert.equal(overpass,2);assert.equal(rows.length,1)
})
test('HTTP 200 provider error pages are not mistaken for usable OSM data',async()=>{
 let count=0
 const rows=await osmBuyerListings('Harbour South, Ontario, Canada',['Offices'],undefined,async(input)=>{
  if(String(input).includes('nominatim'))return new Response(JSON.stringify([{boundingbox:['43','43.2','-80','-79.8']}]))
  count++;return count===1?new Response('<html>database unavailable</html>'):new Response(JSON.stringify({elements:[{type:'node',id:123,tags:{name:'Lumen Properties',office:'company'}}]}))
 })
 assert.equal(count,2);assert.equal(rows.length,1)
})
// #2608: a plan naming one kind of buyer ran out of searches with 9 companies found
test('each kind of buyer is also searched by its own pages, announcements, customers, openings and events, after every kind’s first lanes',()=>{
 const planned=Array.from({length:8},(_,i)=>'planned query '+i)
 const one=expandBuyerQueries(planned,['Software companies'],'Harbour, Ontario, Canada',[],99)
 assert.equal(one.length,19,'the plan’s 8 searches, the kind’s 5 first lanes and its 6 evidence lanes')
 assert.deepEqual(one.slice(13),[
  'Software companies Harbour, Ontario, Canada',
  'Software companies Harbour, Ontario, Canada "about us"',
  'Software companies Harbour, Ontario, Canada (announces OR announced OR launches)',
  'Software companies Harbour, Ontario, Canada (customers OR clients OR "case study")',
  'Software companies Harbour, Ontario, Canada ("open roles" OR "open positions" OR "we are hiring")',
  'Software companies Harbour, Ontario, Canada (raised OR funding OR acquired OR partnership)',
 ])
 const two=expandBuyerQueries([],['Clinics','Studios'],'Harbour, Ontario, Canada',[],99)
 assert.equal(two.length,22)
 assert.ok(two.slice(0,10).every(q=>/site:|\(hiring|\(news|contact$/.test(q)),'both kinds’ first lanes come before any evidence lane')
 assert.equal(expandBuyerQueries([],['Clinics','Studios'],'Harbour, Ontario, Canada',[],10).join('\n'),two.slice(0,10).join('\n'))
})
