'use client'
import {useRef,useState} from 'react'
const unconfirmed = 'We could not confirm whether it started. Try again to check the same request without starting a duplicate.'
// Runs the same search again (POST /api/scan/retry: the original request and offer, one new search per press) and opens it.
// A full page load on purpose: the leads page reads job_id when it loads, so a soft route change from /app/leads would keep the old search.
// Used wherever a failed search offers "Try again": the failure notice, the history card, a campaign, Home.
export default function RetrySearch({jobId,label='Try again',className='btn-primary btn-sm',wrap='mb-4',testid}:{jobId:string;label?:string;className?:string;wrap?:string;testid?:string}) {
  const active=useRef(false), key=useRef<string|null>(null)
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  async function retry() {
    if (active.current) return
    active.current=true;setBusy(true);setError('')
    key.current ??= `retry:${jobId}:${crypto.randomUUID()}`
    try {
      const r=await fetch('/api/scan/retry',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':key.current},body:JSON.stringify({job_id:jobId})})
      const j=await r.json().catch(()=>({}))
      if (r.ok) {
        // The server can accept the search before the response is interrupted.
        // Keep the same operation key until we can open the accepted job.
        if (typeof j?.job_id==='string' && /^[a-f0-9]{24}$/.test(j.job_id)) window.location.assign(new URL(`/app/leads?job_id=${j.job_id}`,window.location.origin).href)
        else setError(unconfirmed)
        return
      }
      setError(j.error==='over_budget'?'Your search budget is used up. Try again after it resets.':typeof j.message==='string'?j.message:typeof j.error==='string'&&!/^[a-z_]+$/.test(j.error)?j.error:'The search could not be restarted. Please try again later.')
    } catch {setError(unconfirmed)}
    finally {active.current=false;setBusy(false)}
  }
  return <div className={wrap}><button type="button" className={className} data-testid={testid} disabled={busy} onClick={()=>void retry()}>{busy?'Starting…':label}</button>{error&&<p role="alert" className="text-sm mt-2">{error}</p>}</div>
}
