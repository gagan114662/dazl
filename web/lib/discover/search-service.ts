import { onChatgptTest } from '../llm/chatgpt-test.ts'
import { sourceBatch, sourceWindow } from '../search/source-batch.ts'
import type { DiscoverUsage } from './agent.ts'

export interface HermesSearchResult { title: string; url: string; snippet: string; date?: string }
export interface HermesSearchResponse { [query: string]: HermesSearchResult[] }

const SEARCH = process.env.HERMES_SEARCH_URL || 'http://127.0.0.1:18902'

// Any HTTP response proves the service is reachable. Cache it briefly so a dead service fails before batch retries.
const SEARCH_PROBE_MS = 4000, SEARCH_PROBE_KEEP_MS = 60_000
const UNREACHABLE_CODES = new Set(['ECONNREFUSED','EHOSTUNREACH','ENETUNREACH','ENOTFOUND','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT','ECONNRESET'])
const searchReachable = new Map<string,number>()
export async function searchServiceReachable(base:string,signal?:AbortSignal,now=Date.now()):Promise<boolean>{
 if((searchReachable.get(base)??0)>now)return true
 try{
  const response=await fetch(`${base}/`,{method:'GET',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(SEARCH_PROBE_MS)]):AbortSignal.timeout(SEARCH_PROBE_MS)})
  await response.body?.cancel().catch(()=>{})
 }catch(error){
  if(signal?.aborted)throw error
  const code=(error as {cause?:{code?:unknown}})?.cause?.code
  const unreachable=error instanceof Error&&(error.name==='TimeoutError'||(error.name==='TypeError'&&typeof code==='string'&&UNREACHABLE_CODES.has(code)))
  if(unreachable){console.warn(JSON.stringify({type:'buyer_search_unreachable',reason:error.name==='TimeoutError'?'timeout':String(code)}));return false}
 }
 searchReachable.set(base,now+SEARCH_PROBE_KEEP_MS)
 return true
}

// locale: the place's language and country (search-locale.ts), so the engines answer with that country's pages.
export async function freeQueries(queries:string[],usage:DiscoverUsage,signal?:AbortSignal,onProgress?:()=>Promise<void>,onBatch?:(data:HermesSearchResponse)=>void,locale?:string|null,cooldown={until:0},followup=false,deadline=Infinity):Promise<HermesSearchResponse>{
 // A signed-in personal search runs the whole turn locally. Unlike the shared
 // search service, there is no cached answer to retrieve after a timeout.
 const singleTurn=onChatgptTest()&&process.env.HERMES_SEARCH_SINGLE_ATTEMPT==='1'
 const window=sourceWindow(followup&&!singleTurn,cooldown)
 window.deadline=Math.min(window.deadline,deadline)
 const data:HermesSearchResponse={};let answered=0,next=0
 // Nothing listening at the search address: the search fails now, not after every batch's retries (searchServiceReachable).
 if(queries.length&&!await searchServiceReachable((process.env.HERMES_SEARCH_URL||SEARCH).replace(/\/$/,''),signal))throw new Error('search_sources_unavailable')
 const batches:Array<string[]>=[];for(let i=0;i<queries.length;i+=3)batches.push(queries.slice(i,i+3))
 // A batch the search service did not answer in time loses its pages: say so, so a thin search is never a silent one.
 const dropped=(batch:string[],status:number|string)=>console.warn(JSON.stringify({type:'buyer_search_batch_dropped',queries:batch.length,status}))
 await Promise.all(Array.from({length:Math.min(3,batches.length)},async()=>{
  for(let i=next++;i<batches.length;i=next++){
   signal?.throwIfAborted();const batch=batches[i];usage.searches+=batch.length;await onProgress?.()
   try{
    const ask=(waitMs:number)=>fetch(`${(process.env.HERMES_SEARCH_URL||SEARCH).replace(/\/$/,'')}/search`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(locale?{queries:batch,locale}:{queries:batch}),signal:signal?AbortSignal.any([signal,AbortSignal.timeout(waitMs)]):AbortSignal.timeout(waitMs)})
    const response=await sourceBatch(ask,{
     size:batch.length,singleTurn,followup,window,answered:()=>answered>0,signal,progress:onProgress,
    })
    if(typeof response!=='object')dropped(batch,response)
    else {
     answered++
     const received:HermesSearchResponse={}
     for(const q of batch){const rows=response.data[q];data[q]=received[q]=Array.isArray(rows)?rows:[]}
     onBatch?.(received)
    }
   }catch(error){if(signal?.aborted)throw error;dropped(batch,error instanceof Error&&error.name==='TimeoutError'?'timeout':'unreachable')}
   await onProgress?.()
  }
 }))
 if(!answered)throw new Error('search_sources_unavailable')
 return data
}

