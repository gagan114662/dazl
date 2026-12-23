import type {SeenPage} from '../discover/agent.ts'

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
export async function readThroughPublicReader(url:string,opts:{gapMs?:number;timeoutMs?:number}={}):Promise<SeenPage|null> {
 if(process.env.DAZL_PUBLIC_READER==='0')return null
 const target=publicAddress(url);if(!target)return null
 const gap=opts.gapMs??3500
 const run=queue.then(async()=>{
  const wait=last+gap-Date.now();if(wait>0)await new Promise(r=>setTimeout(r,wait))
  last=Date.now()
  try{
   const response=await fetch(READER+url,{headers:{accept:'text/plain'},signal:AbortSignal.timeout(opts.timeoutMs??25000)})
   if(!response.ok)return null
   const raw=(await response.text()).slice(0,400_000)
   if(/^Warning: Target URL returned error/m.test(raw))return null
   const cut=raw.indexOf('Markdown Content:');if(cut<0)return null
   const markdown=raw.slice(cut+'Markdown Content:'.length).trim()
   const links=[...new Set([...markdown.matchAll(/\]\(([^)\s]+)\)/g)].flatMap(m=>{try{const u=new URL(m[1],target);return ['http:','https:'].includes(u.protocol)?[u.href]:[]}catch{return []}}))].slice(0,200)
   // Preserve section boundaries before removing the reader's Markdown headings.
   const headings=[...markdown.matchAll(/^(#{1,6})[ \t]+([^\n]+)$/gm)]
   const ends=new Array<number>(headings.length),stack:number[]=[]
   for(let i=headings.length-1;i>=0;i--){
    while(stack.length&&headings[stack[stack.length-1]][1].length>headings[i][1].length)stack.pop()
    ends[i]=stack.length?headings[stack[stack.length-1]].index!:markdown.length
    stack.push(i)
   }
   const plain=(value:string)=>value.replace(/!\[[^\]]*\]\([^)]*\)/g,' ').replace(/\[([^\]]*)\]\([^)]*\)/g,'$1').replace(/^#{1,6}\s*/gm,'').replace(/[*_`]{1,3}/g,'').replace(/[^\S\n]+/g,' ').replace(/ ?\n[ \n]*/g,'\n').trim()
   const heading_sections=headings.map((heading,i)=>({heading:plain(heading[2]),text:plain(markdown.slice(heading.index!+heading[0].length,ends[i]))})).filter(section=>section.heading&&section.text)
   const text=plain(markdown)
   if(text.length<200)return null
   const title=/^Title: (.+)$/m.exec(raw.slice(0,cut))?.[1]?.trim()||null
   return {url,title,page_age:null,text,navigation_links:links,heading_sections} as SeenPage
  }catch{return null}
 })
 queue=run.catch(()=>null)
 return run
}
