import { NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { sameOriginJson } from '@/lib/same-origin'
import { retrySearchBody } from '@/lib/scan/retry-same-search'
import { POST as startScan } from '../route'

export async function POST(req: NextRequest) {
  const user=await requireUser()
  if (!user) return NextResponse.json({error:'Not signed in'},{status:401})
  if (!sameOriginJson(req)) return NextResponse.json({error:'Bad request'},{status:400})
  const input=await req.json().catch(()=>null)
  if (typeof input?.job_id!=='string' || !req.headers.get('Idempotency-Key')) return NextResponse.json({error:'Invalid retry request'},{status:400})
  let body: {query:string;offer:string}|null
  try { body=retrySearchBody(getScanDb(),user.tenantId,input.job_id) } catch (e) {
    const reason=e instanceof Error?e.message:''
    const text=reason==='still_running'?'This search is still running. Open its results instead.':reason==='uncertain_cost'?'The previous search has an uncertain charge. It has not been retried.':'The original selling offer is missing. Start a search from Home.'
    return NextResponse.json({error:text},{status:409})
  }
  if (!body) return NextResponse.json({error:'Search not found'},{status:404})
  const url=new URL('/api/scan',req.url)
  const headers=new Headers(req.headers);headers.delete('content-length')
  return startScan(new NextRequest(url,{method:'POST',headers,body:JSON.stringify(body)}))
}
