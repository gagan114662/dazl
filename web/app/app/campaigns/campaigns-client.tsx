'use client'
import { plainRun, SEARCH_PROBLEM_NEXT } from '@/lib/plain-problem'
import RetrySearch from '../leads/retry-search'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import type { Campaign } from '@/lib/outreach/campaigns'
import type { RunStatus } from '@/lib/run-status'
import { qualificationLines } from '@/lib/outreach/campaign-view'
import { runTone } from '@/lib/run-status'
import { PartialMark } from '../leads/scan-done-notice'
import NewSearchLink from '../new-search-link'
import GoLink from '../ui/go-link'

// One view per search, from discovery to the next action. The steps themselves (review, draft, approve, send, reply)
// stay on their pages with their checks; this page only counts and links.
export default function CampaignsClient() {
  const [list, setList] = useState<(Campaign & { run?: RunStatus | null })[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => { void fetch('/api/campaigns').then(r => r.ok ? r.json() : null).then(j => { if (j?.campaigns) setList((j.campaigns as (Campaign & { run?: RunStatus | null })[]).map(c => c.run?.group === 'technical' && !c.run.save_failed ? { ...c, run: plainRun(c.run), next: { ...c.next, label: SEARCH_PROBLEM_NEXT.text, rerun: true as const } } : c)); else setFailed(true) }).catch(() => setFailed(true)) }, [])
  const stage = (label: string, value: string, more?: string) => (
    <div className="min-w-0" data-testid={`stage-${label.toLowerCase()}`}><div className="text-[10px] uppercase tracking-wide text-[#666]">{label}</div><div className="text-sm">{value}</div>{more && <div className="text-xs text-[#555]">{more}</div>}</div>
  )
  return (
    <div className="p-4 sm:p-8 max-w-5xl">
      <h1 className="text-2xl font-bold tracking-tight mb-1">Campaigns</h1>
      <p className="text-[#555] text-sm mb-6">Each search from finding leads to replies, with the one thing to do next. Counts are what dazl has stored; sent is not delivered.</p>
      {failed && <p className="text-sm" role="alert">Could not load your campaigns. Refresh to retry.</p>}
      {list?.length === 0 && <p className="text-sm text-[#555]">No campaigns yet. <NewSearchLink className="underline" testid="campaigns-new-search" /> starts one.</p>}
      <div className="flex flex-col gap-3">
        {list?.map(c => (
          <article key={c.id} className="card p-4" data-testid="campaign">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-3 mb-3">
              <div className="min-w-0">
                <Link className="font-medium truncate block underline-offset-4 hover:underline" title={c.query} href={`/app/campaigns/${c.id}`} data-testid="campaign-link">{c.query}</Link>
                <div className="text-xs text-[#666] flex flex-wrap items-center gap-2">{new Date(c.created_at * 1000).toLocaleDateString()}
                  {/* How the run ended, in the same words as its page and the Leads history; the full sentence on hover. */}
                  {c.run && <span className={`pill ${runTone(c.run) === 'grey' ? '' : `pill-${runTone(c.run)}`}`} title={c.run.label} data-testid="run-tag" data-group={c.run.group}>{c.run.tag}</span>}
                  {c.run && c.run.group !== 'results' && <span data-testid="run-label">{c.run.label}</span>}
                </div>
                {/* dazl-qa#14: a run that was cut short says so on its card, with the cause */}
                <PartialMark cause={c.run?.partial} />
              </div>
              {c.next.rerun ? <RetrySearch jobId={c.id} label={c.next.label} className="btn-primary text-xs px-3 py-1.5 shrink-0 self-start whitespace-normal text-left" wrap="shrink-0 self-start" testid="next-action" />
                : c.next.href
                ? <GoLink href={c.next.href} className="btn-primary text-xs px-3 py-1.5 shrink-0 self-start whitespace-normal text-left" testid="next-action">{c.next.label}</GoLink>
                : <span className="text-xs text-[#555] shrink-0" data-testid="next-action">{c.next.label}</span>}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 border-t border-black/10 pt-3">
              {/* Found = extracted and saved by the scan; what is still in play after your review is under Qualification. */}
              {stage('Discovery', `${c.discovery.leads} found`, c.discovery.candidates == null ? 'candidates not recorded' : `from ${c.discovery.candidates} candidates`)}
              {stage('Qualification', ...qualificationLines(c.qualification, c.discovery.leads))}
              {stage('Contact', `${c.contact.withContact} with a contact`)}
              {stage('Outreach', `${c.outreach.drafts} draft, ${c.outreach.approved} approved, ${c.outreach.sent} sent`, `${c.outreach.draftsHeld + c.outreach.approvedHeld} held, ${c.outreach.draftsSetup + c.outreach.approvedSetup} waiting on setup`)}
              {stage('Sequence', `${c.sequence.active} running`, `${c.sequence.stopped} finished or stopped`)}
              {stage('Replies', `${c.reply.replied} replied, ${c.reply.interested} interested`, `${c.reply.bounced} bounced, ${c.reply.optOuts} opted out`)}
            </div>
          </article>
        ))}
      </div>
    </div>
  )
}
