'use client'
import {useRef,useState} from 'react'
export default function RetrySearch({jobId}:{jobId:string}) {
  const active=useRef(false), key=useRef<string|null>(null)
  const [busy,setBusy]=useState(false),[error,setError]=useState('')
  async function retry() {
    if (active.current) return
    active.current=true;setBusy(true);setError('')
    key.current ??= `retry:${jobId}:${crypto.randomUUID()}`
    try {
      const r=await fetch('/api/scan/retry',{method:'POST',headers:{'content-type':'application/json','Idempotency-Key':key.current},body:JSON.stringify({job_id:jobId})})
      const j=await r.json().catch(()=>({}))
      if (r.ok && typeof j.job_id==='string' && /^[a-f0-9]{24}$/.test(j.job_id)) { window.location.assign(`/app/leads?job_id=${j.job_id}`);return }
      setError(j.error==='over_budget'?'Your search budget is used up. Try again after it resets.':typeof j.message==='string'?j.message:typeof j.error==='string'&&!/^[a-z_]+$/.test(j.error)?j.error:'The search could not be restarted. Please try again later.')
    } catch {setError('We could not confirm whether it started. Try again to check the same request; it will not create a duplicate.')}
    finally {active.current=false;setBusy(false)}
  }
  return <div className="mb-4"><button type="button" className="btn-primary btn-sm" disabled={busy} onClick={()=>void retry()}>{busy?'Starting…':'Retry'}</button>{error&&<p role="alert" className="text-sm mt-2">{error}</p>}</div>
}
