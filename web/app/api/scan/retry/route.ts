import { SAVE_FAILED_MESSAGE } from '@/lib/plain-problem'
import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { denied } from '@/lib/workspace-access'
import { sameOriginJson } from '@/lib/same-origin'
import { historicalSearch, retrySearchBody, type RetryBody } from '@/lib/scan/retry-same-search'
import { POST as startScan } from '@/app/api/scan/route'

export async function POST(req: NextRequest) {
  const user=await requireUser()
  if (!user) return NextResponse.json({error:'Not signed in'},{status:401})
  // A retry starts a search: the same role check as POST /api/scan, before the stored search is read.
  const no=denied(user,'operate'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({error:'Bad request'},{status:400})
  const input=await req.json().catch(()=>null)
  if (typeof input?.job_id!=='string' || !req.headers.get('Idempotency-Key')) return NextResponse.json({error:'Invalid retry request'},{status:400})
  let body: RetryBody|null
  try { body=await retrySearchBody(await getDb(),user.tenantId,input.job_id,input.revised_query) } catch (e) {
    const reason=e instanceof Error?e.message:''
    if (reason === 'original_controls_unavailable') return NextResponse.json({error:reason},{status:409})
    if (reason === 'discovery_save_failed') return NextResponse.json({error:SAVE_FAILED_MESSAGE,code:reason},{status:409})
    if (reason === 'invalid_revision') return NextResponse.json({error:reason},{status:400})
    const text=reason==='still_running'?'This search is still running. Open its results instead.':reason==='uncertain_cost'?'The previous search has an uncertain charge. It has not been retried.':'The original selling offer is missing. Start a search from Home.'
    return NextResponse.json({error:text},{status:409})
  }
  if (!body) return NextResponse.json({error:'Search not found'},{status:404})
  const url=new URL('/api/scan',req.url)
  const headers=new Headers(req.headers);headers.delete('content-length')
  return startScan(historicalSearch(new NextRequest(url,{method:'POST',headers,body:JSON.stringify(body)})))
}
