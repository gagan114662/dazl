import {publicAddress} from './public-reader.ts'

// The search service asks every engine from one server address. When it reports that every source is resting, the web
// server (a different address) may ask a keyless HTML search page itself. Off unless DAZL_DIRECT_SEARCH=1. Free, no key,
// no account; nothing but the query is sent. One request at a time with a pause, a few queries per call, and a refusal
// rests the fallback (five minutes, doubling to half an hour) so this address is not suspended too. It never throws:
// whatever goes wrong, the answer is simply missing and the caller carries on as if the fallback did not exist.
const ENDPOINT='https://html.duckduckgo.com/html/'
const AGENT='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
export const DIRECT_SEARCH_MAX_QUERIES=3
const REST_MS=300_000,REST_MAX_MS=1_800_000
export interface DirectResult {title:string;url:string;snippet:string}
let queue:Promise<unknown>=Promise.resolve(),last=0,restUntil=0,refusals=0
export const directSearchEnabled=():boolean=>process.env.DAZL_DIRECT_SEARCH==='1'
export function resetDirectSearch():void{last=0;restUntil=0;refusals=0}

const ENTITIES:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '}
const plain=(markup:string)=>markup.replace(/<[^>]*>/g,'').replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,(whole,dec,hex,name)=>dec?String.fromCodePoint(Number(dec)):hex?String.fromCodePoint(parseInt(hex,16)):ENTITIES[String(name).toLowerCase()]??whole).replace(/\s+/g,' ').trim()
// The page wraps each result address in its own redirect (…/l/?uddg=<address>); the address itself is what is kept.
function target(href:string):string|null {
 try{
  const u=new URL(plain(href),ENDPOINT)
  const own=/(?:^|\.)duckduckgo\.com$/i.test(u.hostname)
  if(own&&u.pathname!=='/l/')return null
  const out=own?u.searchParams.get('uddg'):u.href
  return out&&publicAddress(out)?out:null
 }catch{return null}
}
export function parseResultPage(html:string):DirectResult[] {
 const rows:DirectResult[]=[]
 const blocks=html.split(/<a\b(?=[^>]*\bclass="[^"]*\bresult__a\b)/i).slice(1)
 for(const block of blocks){
  const href=/^[^>]*\bhref="([^"]*)"/i.exec(block)?.[1],title=/^[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1]
  const url=href?target(href):null;if(!url||!title)continue
  const snippet=/<a\b[^>]*\bclass="[^"]*\bresult__snippet\b[^>]*>([\s\S]*?)<\/a>/i.exec(block)?.[1]
  rows.push({title:plain(title).slice(0,300),url,snippet:plain(snippet??title).slice(0,1000)})
  if(rows.length===12)break
 }
 return rows
}

export async function directSearch(queries:string[],opts:{signal?:AbortSignal;gapMs?:number;timeoutMs?:number}={}):Promise<Record<string,DirectResult[]>> {
 const out:Record<string,DirectResult[]>={}
 if(!directSearchEnabled())return out
 const wanted=[...new Set(queries.map(q=>q.trim()).filter(Boolean))].slice(0,DIRECT_SEARCH_MAX_QUERIES)
 const gap=opts.gapMs??2500
 const run=queue.then(async()=>{
  for(const query of wanted){
   if(opts.signal?.aborted||Date.now()<restUntil)break
   const wait=last+gap+(gap?Math.random()*gap/2:0)-Date.now();if(wait>0)await new Promise(r=>setTimeout(r,wait))
   last=Date.now()
   try{
    const timeout=AbortSignal.timeout(opts.timeoutMs??10_000)
    const response=await fetch(ENDPOINT+'?'+new URLSearchParams({q:query}),{headers:{'user-agent':AGENT,accept:'text/html','accept-language':'en-CA,en;q=0.9'},redirect:'error',signal:opts.signal?AbortSignal.any([opts.signal,timeout]):timeout})
    const rows=response.status===200?parseResultPage((await response.text()).slice(0,1_000_000)):[]
    if(rows.length){out[query]=rows;refusals=0;continue}
    // Anything but a page of results (a challenge page answers 202, a limit 429 or 403) is a refusal: stop and rest.
    refusals++;restUntil=Date.now()+Math.min(REST_MS*2**(refusals-1),REST_MAX_MS);break
   }catch{break}
  }
 }).catch(()=>{})
 queue=run
 await run
 return out
}
