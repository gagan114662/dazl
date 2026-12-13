import type {HermesSearchResult} from './hermes-search.ts'
let geoTail:Promise<unknown>=Promise.resolve(),lastGeo=0
const geoCache=new Map<string,Promise<unknown>>()
// The roles are the ones this search's own plan named as signing for this purchase. With none, the profile lane asks without a
// role: a role is never made up here.
export function expandBuyerQueries(base:string[],types:string[],location:string,roles:string[],max=52):string[]{
 const categories=types.slice(0,10)
 const who=[...new Set(roles.map(role=>role.replace(/["()]/g,' ').replace(/\s+/g,' ').trim()).filter(role=>role&&role.length<=60))].slice(0,6).map(role=>role.includes(' ')?`"${role}"`:role).join(' OR ')
 const lanes=categories.flatMap(type=>[
  `${type} ${location} site:google.com/maps`,
  `${type} ${location} site:linkedin.com/in`+(who?` (${who})`:''),
  `${type} ${location} (hiring OR careers OR vacancies)`,
  `${type} ${location} (news OR opening OR expansion)`,
  `${type} ${location} (team OR staff OR leadership) contact`,
 ])
 return [...new Set([...base,...lanes])].slice(0,max)
}
// Which OpenStreetMap tags mark each kind of buyer is asked of the model, once per kind per search. Only an answer shaped like a tag
// (lowercase key=value) is used, at most OSM_TAGS_PER_TYPE a kind; a kind the model has no tag for, or a call that fails, gets none.
export const OSM_TAGS_PER_TYPE=6
const OSM_TAG=/^[a-z][a-z0-9_:]{0,39}=[a-z0-9][a-z0-9_]{0,39}$/
export const cleanOsmTags=(value:unknown):string[]=>[...new Set(Array.isArray(value)?value.filter((tag):tag is string=>typeof tag==='string'&&OSM_TAG.test(tag)):[])].slice(0,OSM_TAGS_PER_TYPE)
export type OsmTagsFor=(types:string[])=>Promise<string[]>
export function osmTagMapper(ask:(prompt:string)=>Promise<unknown>):OsmTagsFor{
 const cache=new Map<string,Promise<string[]>>(),key=(type:string)=>type.trim().toLowerCase()
 return async types=>{
  const missing=[...new Map(types.filter(type=>key(type)&&!cache.has(key(type))).map(type=>[key(type),type.trim().slice(0,120)])).values()]
  if(missing.length){
   const answer=ask('For each kind of organisation in KINDS, give the OpenStreetMap tags that mappers put on a place of that kind, as the OpenStreetMap wiki documents them: lowercase key=value pairs, up to '+OSM_TAGS_PER_TYPE+' a kind, the most specific first. Give an empty list for a kind no tag fits; never invent a tag. Return ONLY JSON: {"tags":[[...],...]}, one list for each kind, in the same order.\nKINDS: '+JSON.stringify(missing))
    .then(value=>(value as {tags?:unknown}|null)?.tags,()=>null)
   missing.forEach((type,i)=>cache.set(key(type),answer.then(tags=>cleanOsmTags(Array.isArray(tags)&&tags.length===missing.length?tags[i]:null))))
  }
  return [...new Set((await Promise.all(types.map(type=>cache.get(key(type))??[]))).flat())].slice(0,24)
 }
}
export async function osmBuyerListings(location:string,types:string[],signal?:AbortSignal,fetchImpl:typeof fetch=fetch,tagsFor?:OsmTagsFor):Promise<HermesSearchResult[]>{
 // Nothing is asked of the map without tags for these buyers: no kind of place is assumed.
 const selectors=(await tagsFor?.(types)??[]).filter(tag=>OSM_TAG.test(tag)).map(tag=>{const at=tag.indexOf('=');return `["${tag.slice(0,at)}"="${tag.slice(at+1)}"]`})
 if(!selectors.length)return []
 const headers={'User-Agent':'Dazl/1.0 (+https://dazl.ai)','Accept':'application/json'}
 let pending=geoCache.get(location)
 if(!pending){
  pending=geoTail.catch(()=>{}).then(async()=>{
   const pause=Math.max(0,lastGeo+1000-Date.now());if(pause)await new Promise(r=>setTimeout(r,pause))
   signal?.throwIfAborted();lastGeo=Date.now()
   const response=await fetchImpl('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q='+encodeURIComponent(location),{headers,signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)})
   if(!response.ok)throw new Error('osm_geocode_unavailable')
   return response.json()
  })
  geoTail=pending;geoCache.set(location,pending);if(geoCache.size>100)geoCache.delete(geoCache.keys().next().value!)
  pending.catch(()=>{geoCache.delete(location)})
 }
 const places=await pending;const box=Array.isArray(places)&&places[0]?.boundingbox
 if(!Array.isArray(box)||box.length!==4)throw new Error('osm_market_unresolved')
 const [s,n,w,e]=box.map(Number)
 if(![s,n,w,e].every(Number.isFinite)||s>=n||w>=e||s< -90||n>90||w< -180||e>180||n-s>2||e-w>2)throw new Error('osm_market_too_broad')
 const query='[out:json][timeout:20];('+selectors.map(q=>`nwr["name"]${q}(${s},${w},${n},${e});`).join('')+');out center tags 180;'
 type Entry={type?:string;id?:number;tags?:Record<string,string>}
 let data:{elements:Entry[]}|null=null
 for(const endpoint of ['https://overpass.private.coffee/api/interpreter','https://overpass.kumi.systems/api/interpreter','https://maps.vk.com/osm/tools/overpass/api/interpreter']){
  try{const response=await fetchImpl(endpoint,{method:'POST',headers:{...headers,'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({data:query}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(25000)]):AbortSignal.timeout(25000)});if(response.ok){const body=await response.json();if(Array.isArray(body.elements)){data=body;break}}}catch(error){if(signal?.aborted)throw error}
 }
 if(!data)throw new Error('osm_listings_unavailable')
 return data.elements.slice(0,180).flatMap((item:{type?:string;id?:number;tags?:Record<string,string>})=>{
  const tags=item.tags,name=tags?.name
  if(!name||!['node','way','relation'].includes(item.type??'')||!Number.isSafeInteger(item.id)||item.id!<=0)return []
  let url=`https://www.openstreetmap.org/${item.type}/${item.id}`
  try{const u=new URL(tags.website??tags['contact:website']);if(['https:','http:'].includes(u.protocol)&&!u.username&&!u.password)url=u.href}catch{/* the actual mapped record remains the source */}
  return [{title:name,url,snippet:'OpenStreetMap listing tags: '+JSON.stringify(tags)}]
 })
}
