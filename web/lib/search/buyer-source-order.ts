import type {HermesSearchResult,HermesSearchResponse} from './hermes-search.ts'
export function interleaveBuyerResults(queries:string[],results:HermesSearchResponse,limit:number):HermesSearchResult[]{
 const out:HermesSearchResult[]=[],seen=new Set<string>()
 const maximum=Math.max(0,...queries.map(q=>Array.isArray(results[q])?results[q].length:0))
 for(let rank=0;rank<maximum&&out.length<limit;rank++)for(const query of queries){
  const hit=Array.isArray(results[query])?results[query][rank]:null
  if(hit&&typeof hit.url==='string'&&!seen.has(hit.url)){seen.add(hit.url);out.push(hit)}
  if(out.length>=limit)break
 }
 return out
}
