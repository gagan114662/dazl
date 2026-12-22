import { dateMentions } from '../scan/date-in-text.ts'
import { reasonAgeDays, reasonLimitDays } from '../discover/reason-dates.ts'
import type {HermesSearchResult,HermesSearchResponse} from '../discover/search-service.ts'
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

// A scheduling hint only. The search result is never copied onto a lead.
// Consider the literal title and snippet, not the search engine's timestamp.
export function datedVacancy(row: HermesSearchResult, match: (text: string) => string | undefined, now: Date) {
  const text = row.title + ' ' + row.snippet
  const mentions = dateMentions(text)
  if (mentions.length !== 1 || !mentions[0].day || mentions[0].ambiguous) return false
  const day = mentions[0]
  const age = reasonAgeDays(day.day, now)
  if (age === null || age < 0 || age > reasonLimitDays()) return false
  return !!match(text.slice(Math.max(0,day.index - 200),day.end + 200))
}
