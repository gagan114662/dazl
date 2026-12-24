import {searchPlace} from './wide-area.ts'
import {endsInTitleNoun} from '../scan/hiring-role-match.ts'
import type {HermesSearchResult} from './hermes-search.ts'
let geoTail:Promise<unknown>=Promise.resolve(),lastGeo=0
const geoCache=new Map<string,Promise<unknown>>()
// A planner can attach a vacancy to the employer category. Keep the vacancy in
// the brief and event search, but look for the employer and its contacts without
// requiring the purchasing role and the job title to appear on the same page.
export function employerCategory(type: string): string {
 // A practice described in the brief belongs in the evidence queries and fit
 // review. Requiring it in profile headlines instead surfaces its suppliers.
 const practice = /^(.+?)\s+(?:that|who|which)\s+(?:do|does|handle|handles|manage|manages|perform|performs|run|runs)\s+(?:their|its)\s+own\s+.+$/iu.exec(type.trim())
 if (practice && !/\b(?:not|without|never|no|excluding|except)\b|(?:^|\s)(?:and|or|&)$/iu.test(type)) return practice[1]
 const match = /^(.+?)\s+(?:(?:that|who)\s+)?(?:(?:are|is)\s+)?(?:hiring|recruiting(?:\s+for)?)\s+(.+)$/iu.exec(type.trim())
 if (!match || !endsInTitleNoun(match[2]) || /\b(?:not|without|never|no)\b|(?:^|\s)(?:and|or|&)$/iu.test(match[1])) return type
 return match[1]
}
export function expandBuyerQueries(base:string[],types:string[],location:string,roles:string[],max=52):string[]{
 const categories=types.slice(0,10).map(employerCategory),who=roles.slice(0,3).join(' OR ')||'leadership OR team'   // the plan's own roles; none derived: role-neutral words (docs/SPEC.md)
 const lanes=categories.flatMap((type,i)=>{const place=searchPlace(location,i);return [
  `${type} ${place} site:google.com/maps`,
  `${type} ${place} site:linkedin.com/in (${who})`,
  `${type} ${place} (hiring OR careers OR vacancies)`,
  `${type} ${place} (news OR opening OR expansion)`,
  `${type} ${place} (team OR staff OR leadership) contact`,
 ]})
 // #2608: five lanes were too few for a plan naming one kind of buyer, which ran out of searches with its budget unspent. These
 // evidence lanes come after every kind's first lanes, so a plan of many kinds keeps all of those within max.
 const evidence=categories.flatMap((type,i)=>{const place=searchPlace(location,i);return [
  `${type} ${place}`,
  `${type} ${place} "about us"`,
  `${type} ${place} (announces OR announced OR launches)`,
  `${type} ${place} (customers OR clients OR "case study")`,
  `${type} ${place} ("open roles" OR "open positions" OR "we are hiring")`,
  `${type} ${place} (raised OR funding OR acquired OR partnership)`,
 ]})
 return [...new Set([...base,...lanes,...evidence])].slice(0,max)
}
const headers={'User-Agent':'Dazl/1.0 (+https://dazl.ai)','Accept':'application/json'}
// Where a named place is, anywhere in the world: OpenStreetMap's first answer, its boundary included, one request a second.
async function geocode(location:string,signal?:AbortSignal,fetchImpl:typeof fetch=fetch):Promise<unknown>{
 let pending=geoCache.get(location)
 if(!pending){
  pending=geoTail.catch(()=>{}).then(async()=>{
   const pause=Math.max(0,lastGeo+1000-Date.now());if(pause)await new Promise(r=>setTimeout(r,pause))
   signal?.throwIfAborted();lastGeo=Date.now()
   const response=await fetchImpl('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&addressdetails=1&polygon_geojson=1&polygon_threshold=0.005&q='+encodeURIComponent(location),{headers,signal:signal?AbortSignal.any([signal,AbortSignal.timeout(10000)]):AbortSignal.timeout(10000)})
   if(!response.ok)throw new Error('osm_geocode_unavailable')
   return response.json()
  })
  geoTail=pending;geoCache.set(location,pending);if(geoCache.size>100)geoCache.delete(geoCache.keys().next().value!)
  pending.catch(()=>{geoCache.delete(location)})
 }
 return pending
}
export interface Place{box:[number,number,number,number];country:string|null;shape:{type:string;coordinates:unknown}|null}
/** A place's rectangle (south, west, north, east), country and real boundary, or null when the map does not know it. */
export async function resolvePlace(location:string,signal?:AbortSignal,fetchImpl:typeof fetch=fetch):Promise<Place|null>{
 const places=await geocode(location,signal,fetchImpl),found=Array.isArray(places)?places[0]:null
 const [s,n,w,e]=Array.isArray(found?.boundingbox)?found.boundingbox.map(Number):[]
 if(![s,n,w,e].every(Number.isFinite)||s>=n||w>=e)return null
 const code=String(found.address?.country_code??''),country=/^[a-z]{2}$/i.test(code)?code.toUpperCase():null,shape=found.geojson
 return {box:[s,w,n,e],country,
  shape:shape?.type==='Polygon'||shape?.type==='MultiPolygon'?{type:shape.type,coordinates:shape.coordinates}:null}
}
export async function osmBuyerListings(location:string,types:string[],signal?:AbortSignal,fetchImpl:typeof fetch=fetch):Promise<HermesSearchResult[]>{
 const places=await geocode(location,signal,fetchImpl);const box=Array.isArray(places)&&places[0]?.boundingbox
 if(!Array.isArray(box)||box.length!==4)throw new Error('osm_market_unresolved')
 const [s,n,w,e]=box.map(Number)
 if(![s,n,w,e].every(Number.isFinite)||s>=n||w>=e||s< -90||n>90||w< -180||e>180||n-s>2||e-w>2)throw new Error('osm_market_too_broad')
 const kind=types.join(' ').toLowerCase(),selectors=['["office"]']
 if(/school|education|college|university/.test(kind))selectors.push('["amenity"~"^(school|college|university)$"]')
 if(/venue|event|conference|community/.test(kind))selectors.push('["amenity"~"^(events_venue|conference_centre|community_centre)$"]')
 if(/hotel|hospitality|accommodation/.test(kind))selectors.push('["tourism"="hotel"]')
 if(/medical|clinic|health|dental/.test(kind))selectors.push('["amenity"~"^(clinic|hospital|doctors|dentist)$"]')
 if(/retail|shop|store/.test(kind))selectors.push('["shop"]')
 if(/manufactur|industrial|factory/.test(kind))selectors.push('["man_made"="works"]')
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
