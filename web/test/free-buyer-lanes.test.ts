import test from 'node:test'
import assert from 'node:assert/strict'
import {expandBuyerQueries,osmBuyerListings,osmTagMapper} from '../lib/search/free-buyer-lanes.ts'
const officeTags=async()=>['office=company']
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
 },officeTags)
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
 },officeTags)
 assert.equal(overpass,2);assert.equal(rows.length,1)
})
test('HTTP 200 provider error pages are not mistaken for usable OSM data',async()=>{
 let count=0
 const rows=await osmBuyerListings('Harbour South, Ontario, Canada',['Offices'],undefined,async(input)=>{
  if(String(input).includes('nominatim'))return new Response(JSON.stringify([{boundingbox:['43','43.2','-80','-79.8']}]))
  count++;return count===1?new Response('<html>database unavailable</html>'):new Response(JSON.stringify({elements:[{type:'node',id:123,tags:{name:'Lumen Properties',office:'company'}}]}))
 },officeTags)
 assert.equal(count,2);assert.equal(rows.length,1)
})

// Orders B1 and B3: who signs and which map tags mark a buyer come from the search itself, for any kind of buyer.
test('the profile lane asks for the roles the plan named, every one of them, and for no role when the plan named none',()=>{
 const named=expandBuyerQueries([],['Boat yards'],'Harbour, Ontario, Canada',['Yard foreman','Harbour master','Bursar','Fleet "lead" (acting)'])
 const profile=named.find(q=>q.includes('linkedin.com/in'))!
 assert.equal(profile,'Boat yards Harbour, Ontario, Canada site:linkedin.com/in ("Yard foreman" OR "Harbour master" OR Bursar OR "Fleet lead acting")')
 for(const roles of [[],['  ','"()']]){
  const none=expandBuyerQueries([],['Boat yards'],'Harbour, Ontario, Canada',roles)
  assert.equal(none.find(q=>q.includes('linkedin.com/in')),'Boat yards Harbour, Ontario, Canada site:linkedin.com/in')
  assert.ok(!none.some(q=>/\b(?:owner|manager|HR)\b/i.test(q)),'no role is invented: '+none.join(' | '))
 }
})
const mapFetch=(queries:string[])=>async(input:unknown,init?:RequestInit)=>{
 if(String(input).includes('nominatim'))return new Response(JSON.stringify([{boundingbox:['43','43.2','-80','-79.8']}]))
 queries.push(String((init?.body as URLSearchParams).get('data')));return new Response(JSON.stringify({elements:[{type:'node',id:9,tags:{name:'Keel & Rope'}}]}))
}
test('any kind of buyer is looked up on the map by the tags the model gives for it; nothing but a well-formed tag reaches the query',async()=>{
 const asked:string[]=[],queries:string[]=[]
 const tagsFor=osmTagMapper(async prompt=>{asked.push(prompt);return {tags:[['craft=boatbuilder','leisure=marina','Amenity=Bar','shop','x=y](1,2,3,4);node(0,0,1,1','office="a"',7,'a=b','c=d','e=f','g=h','i=j'],['amenity=ferry_terminal']]}})
 const rows=await osmBuyerListings('Harbour East, Ontario, Canada',['Boat yards','Ferry operators'],undefined,mapFetch(queries) as typeof fetch,tagsFor)
 assert.equal(rows.length,1);assert.equal(asked.length,1);assert.ok(asked[0].includes('Boat yards')&&asked[0].includes('Ferry operators'))
 assert.equal(queries[0],'[out:json][timeout:20];('+['craft"="boatbuilder','leisure"="marina','a"="b','c"="d','e"="f','g"="h','amenity"="ferry_terminal'].map(t=>`nwr["name"]["${t}"](43,-80,43.2,-79.8);`).join('')+');out center tags 180;')
 // the same kinds are not asked about twice in one search; a new kind is asked alone
 assert.deepEqual(await tagsFor(['boat yards ','Ferry operators']),['craft=boatbuilder','leisure=marina','a=b','c=d','e=f','g=h','amenity=ferry_terminal']);assert.equal(asked.length,1)
 await tagsFor(['Boat yards','Sail lofts']);assert.equal(asked.length,2);assert.ok(asked[1].includes('Sail lofts')&&!asked[1].includes('Boat yards'))
})
test('no tags, a failed model call, a wrong-shaped answer or no mapper at all: the map is not asked, and no kind of place is assumed',async()=>{
 for(const ask of [async()=>({tags:[[]]}),async()=>{throw new Error('model_request_failed')},async()=>({tags:'amenity=clinic'}),async()=>({tags:[['a=b'],['c=d']]}),async()=>null,undefined]){
  const urls:string[]=[]
  const rows=await osmBuyerListings('Harbour North, Ontario, Canada',['Dental clinics'],undefined,(async(input:unknown)=>{urls.push(String(input));return new Response('{}')}) as typeof fetch,ask&&osmTagMapper(ask))
  assert.deepEqual(rows,[]);assert.deepEqual(urls,[])
 }
})
