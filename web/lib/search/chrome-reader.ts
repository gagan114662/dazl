import type {SeenPage} from '../discover/agent.ts'
import {publicAddress,readThroughPublicReader} from './public-reader.ts'

// The third page reader. Many company websites answer a server, and the keyless public reader too, with a refusal; a
// person's browser is let in. ops/chrome_reader.mjs is a small service that loads a PUBLIC page in headless Chrome and
// returns its title and visible text (it obeys robots.txt, refuses private addresses, paces itself and solves no puzzle).
// DAZL_CHROME_READER_URL names the service; unset, this reader is off and nothing changes. DAZL_CHROME_READER_TOKEN is
// sent as a bearer token when set. Only the page's own public address is sent. Whatever goes wrong, the answer is null.
export const chromeReaderEnabled=():boolean=>Boolean(process.env.DAZL_CHROME_READER_URL?.trim())
export async function readThroughChromeReader(url:string,opts:{timeoutMs?:number}={}):Promise<SeenPage|null> {
 const service=process.env.DAZL_CHROME_READER_URL?.trim();if(!service||!publicAddress(url))return null
 try{
  const token=process.env.DAZL_CHROME_READER_TOKEN?.trim()
  const response=await fetch(service.replace(/\/+$/,'')+'/read',{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify({url}),signal:AbortSignal.timeout(opts.timeoutMs??45_000)})
  if(!response.ok)return null
  const body=await response.json() as {ok?:unknown;title?:unknown;text?:unknown;links?:unknown}
  if(!body||body.ok!==true||typeof body.text!=='string')return null
  const text=body.text.slice(0,400_000).trim();if(text.length<200)return null
  const links=Array.isArray(body.links)?[...new Set(body.links.filter((l):l is string=>typeof l==='string'&&/^https?:\/\//i.test(l)))].slice(0,200):[]
  return {url,title:typeof body.title==='string'&&body.title.trim()?body.title.trim().slice(0,300):null,page_age:null,text,navigation_links:links}
 }catch{return null}
}
// A page the direct reader could not open: the keyless public reader first, the Chrome service only when that gave nothing.
export async function readHardPage(url:string,opts:{gapMs?:number;timeoutMs?:number}={}):Promise<SeenPage|null> {
 return await readThroughPublicReader(url,opts).catch(()=>null)??await readThroughChromeReader(url)
}
