import type {SeenPage} from '../discover/agent.ts'
import {markdownSections} from '../section-evidence.ts'
import {pageHttpFailure,pageTransportFailure,type PageReadFailure} from '../evals/page-read-failure.ts'

// Some public request boards answer a server with a browser challenge instead of the page. A person reads them through a
// rendering reader; so does this. Keyless and free (r.jina.ai), used only for a PUBLIC page the direct reader could not open,
// one request at a time. Nothing but the page's own public address is sent. DAZL_PUBLIC_READER=0 switches it off.
const READER='https://r.jina.ai/'
const PRIVATE=/^(?:localhost|127\.|0\.|10\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|\[)/i
let queue:Promise<unknown>=Promise.resolve(),last=0
export function publicAddress(value:string):URL|null {
 try{
  const u=new URL(value)
  if(!['http:','https:'].includes(u.protocol)||u.username||u.password||PRIVATE.test(u.hostname)||!u.hostname.includes('.')||/\.(?:local|internal|lan|test|invalid)$/i.test(u.hostname))return null
  return u
 }catch{return null}
}
export async function readThroughPublicReader(url:string,opts:{gapMs?:number;timeoutMs?:number;onFailure?:(reason:PageReadFailure)=>void}={}):Promise<SeenPage|null> {
 const failed=(reason:PageReadFailure):null=>{opts.onFailure?.(reason);return null}
 if(process.env.DAZL_PUBLIC_READER==='0')return failed('skipped_by_rule')
 const target=publicAddress(url);if(!target)return failed('skipped_by_rule')
 const gap=opts.gapMs??3500
 const run=queue.then(async()=>{
  const wait=last+gap-Date.now();if(wait>0)await new Promise(r=>setTimeout(r,wait))
  last=Date.now()
  try{
   const response=await fetch(READER+url,{headers:{accept:'text/plain'},signal:AbortSignal.timeout(opts.timeoutMs??25000)})
   if(!response.ok)return failed(pageHttpFailure(response.status))
   const body=await response.text(),raw=body.slice(0,400_000)
   const warning=/^Warning: Target URL returned error(?:\s+(\d{3}))?/m.exec(raw)
   if(warning)return failed(pageHttpFailure(Number(warning[1])))
   const cut=raw.indexOf('Markdown Content:');if(cut<0)return failed(body.length>raw.length?'too_large':'not_html')
   const markdown=raw.slice(cut+'Markdown Content:'.length).trim()
   const links=[...new Set([...markdown.matchAll(/\]\(([^)\s]+)\)/g)].flatMap(m=>{try{const u=new URL(m[1],target);return ['http:','https:'].includes(u.protocol)?[u.href]:[]}catch{return []}}))].slice(0,200)
   // The words as a reader sees them: links keep their text, images and markup go.
   const text=markdown.replace(/!\[[^\]]*\]\([^)]*\)/g,' ').replace(/\[([^\]]*)\]\([^)]*\)/g,'$1').replace(/^#{1,6}\s*/gm,'').replace(/[*_`]{1,3}/g,'').replace(/[^\S\n]+/g,' ').replace(/ ?\n[ \n]*/g,'\n').trim()
   if(text.length<200)return failed(/verify you are human|captcha|just a moment|access denied/i.test(text)?'blocked':body.length>raw.length?'too_large':'other')
   const title=/^Title: (.+)$/m.exec(raw.slice(0,cut))?.[1]?.trim()||null
   const heading_sections=markdownSections(markdown)
   return {url,title,page_age:null,text,navigation_links:links,...(heading_sections.length?{heading_sections}:{})} as SeenPage
  }catch(error){return failed(pageTransportFailure(error))}
 })
 queue=run.catch(()=>null)
 return run
}
