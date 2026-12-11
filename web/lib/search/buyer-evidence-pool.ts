export interface BuyerEvidence {title:string;url:string;snippet:string;date?:string}
export function collectBuyerEvidence(queries:string[],data:Record<string,BuyerEvidence[]>,limit=120):Map<string,BuyerEvidence>{
 const out=new Map<string,BuyerEvidence>()
 const bound=Math.min(300,Math.max(1,Math.floor(limit)))
 for(let rank=0;rank<bound&&out.size<bound;rank++)for(const query of queries){
  const row=Array.isArray(data[query])?data[query][rank]:null
  if(!row||typeof row.title!=='string'||typeof row.snippet!=='string')continue
  try{const u=new URL(row.url);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)continue}catch{continue}
  out.set(row.url,{title:row.title.slice(0,300),url:row.url,snippet:row.snippet.slice(0,1000),...(row.date?{date:row.date}:{})})
  if(out.size>=bound)break
 }
 return out
}
