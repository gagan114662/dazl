'use client'
import {useState} from 'react'
import { sourceReadStatus, sourceReviewProblem } from '@/lib/scan/review-action'
import Caveat from '@/app/app/caveat'
export default function SourceReview(){
 const [value,setValue]=useState({company:'',signal:'',source_url:'',excerpt:'',contact:'',event_date:''})
 const [busy,setBusy]=useState(false),[error,setError]=useState('')
 const [result,setResult]=useState<{job_id:string;check:{fetch_status:string;quote_match:boolean;company_named:boolean;contact_match:boolean}}|null>(null)
 async function submit(e:React.FormEvent){e.preventDefault();setBusy(true);setError('');setResult(null)
 try {
  const r=await fetch('/api/leads/source-review',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(value),signal:AbortSignal.timeout(30000)})
  const b=await r.json().catch(()=>null)
  if(!r.ok){setError(sourceReviewProblem(r.status,b?.error));return}
  if(typeof b?.job_id!=='string'||!/^[a-f0-9]{24}$/.test(b.job_id)||typeof b.check?.fetch_status!=='string'||
      ![b.check.quote_match,b.check.company_named,b.check.contact_match].every(v=>typeof v==='boolean')){
   setError(sourceReviewProblem(r.status));return
  }
  setResult(b)
 } catch {setError(sourceReviewProblem(0))} finally {setBusy(false)}}
 return <details className="mb-4 text-sm text-[#333]">
 <summary className="cursor-pointer">Review a source you found (no AI or paid enrichment)</summary>
 <form onSubmit={e=>void submit(e)} className="card p-4 mt-2 space-y-3">
 <Caveat className="text-xs" summary="Checks one public page for your exact quote; it does not verify intent, need, date, ownership or consent, and the lead lands in needs review.">Save one company and your claim with an exact source quote. One public HTTPS page is checked, with no model, paid renderer or enrichment. This does not verify buying intent, current need, date, ownership or consent. It lands in needs-review, not confirmed by you.</Caveat>
 {([['company','Company',150],['signal','Your signal claim',500],['source_url','Public HTTPS source URL',500],['excerpt','Exact quote from the page (20-400 characters)',400],['contact','Email shown on that source (optional)',254],['event_date','Claimed event date, YYYY-MM-DD (optional)',10]] as const).map(([key,label,max])=><label className="block text-xs" key={key}>{label}{key==='excerpt'||key==='signal'?<textarea className="field w-full mt-1" rows={3} required maxLength={max} minLength={key==='excerpt'?20:1} value={value[key]} onChange={e=>setValue({...value,[key]:e.target.value})}/>:<input className="field w-full mt-1" required={key==='company'||key==='source_url'} maxLength={max} value={value[key]} onChange={e=>setValue({...value,[key]:e.target.value})}/>}</label>)}
 <button disabled={busy} className="font-mono text-xs uppercase border border-black px-3 py-2 disabled:opacity-40">{busy?'Checking source...':'Check source and save for review'}</button>
 {error&&<p role="alert" className="text-xs">{error}</p>}
 {result&&<div className="border-l-2 border-black pl-3 text-xs" role="status"><p>Saved for review. {sourceReadStatus(result.check.fetch_status)}.</p>{result.check.fetch_status==='fetched'&&<p>{result.check.quote_match?(result.check.company_named?'The quote matched and the page named the company.':'The quote matched, but the company name is unconfirmed.'):'The exact quote was missing.'} {result.check.contact_match?'The page listed the supplied email.':'No email was supplied or the page didn’t list it.'}</p>}<p>No signal meaning, event date, buying need or human confirmation was verified.</p><a className="underline" href={`/app/leads?job_id=${result.job_id}`}>Open saved source review</a></div>}
 </form></details>
}
