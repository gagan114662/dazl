// The plan is asked as two questions at once: the company plan, and the list of sites where these buyers post requests
// (response_kind 'buyer_venues'). Most tests script the model by the order of its answers and are not about that list, so for
// them the venues question is answered here with an empty list and never reaches their mock. A mock that names 'buyer_venues'
// in its own code answers the question itself.
export function answerVenuesAside():void{
 let inner=globalThis.fetch
 const wrap=(fn:typeof fetch):typeof fetch=>fn.toString().includes('buyer_venues')?fn:(async(input,init)=>{
  if(typeof init?.body==='string'&&init.body.includes('"response_kind":"buyer_venues"'))return Response.json({text:JSON.stringify({venues:[]})})
  // Which map tags mark the plan's buyers ('buyer_map_tags') is likewise beside the point of such a test: no tags, so the map is not asked.
  if(typeof init?.body==='string'&&init.body.includes('"response_kind":"buyer_map_tags"')&&!fn.toString().includes('buyer_map_tags'))return Response.json({text:JSON.stringify({tags:[]})})
  return fn(input,init)
 }) as typeof fetch
 let current=inner
 Object.defineProperty(globalThis,'fetch',{configurable:true,get:()=>current,set:(fn:typeof fetch)=>{inner=fn;current=wrap(fn)}})
}
