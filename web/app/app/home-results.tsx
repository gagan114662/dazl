'use client'
// Jobs-style dashboard: Show ONLY what matters.
// 1. Ready leads count (the one metric that matters)
// 2. Latest leads (recent results)
// Everything else creates anxiety. Keep it minimal.
import Link from 'next/link'
import { useEffect, useState } from 'react'
import type { HomeReady } from '@/lib/outreach/home-ready'

const day = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })

type LatestLead = { id: string; company: string; job_id: string; created_at: number }

export default function HomeResultsPanel() {
  const [ready, setReady] = useState<HomeReady | 'failed' | null>(null)
  const [leads, setLeads] = useState<LatestLead[] | null>(null)
  
  useEffect(() => {
    void fetch('/api/home/ready').then(x => x.ok ? x.json() : Promise.reject(new Error(String(x.status))))
      .then(j => setReady(j && typeof j === 'object' && typeof j.ready === 'number' ? j as HomeReady : 'failed')).catch(() => setReady('failed'))
  }, [])
  
  useEffect(() => {
    void fetch('/api/home/results').then(x => x.ok ? x.json() : Promise.reject(new Error(String(x.status))))
      .then(j => setLeads(j?.latest_leads ?? [])).catch(() => setLeads([]))
  }, [])
  
  // Don't show anything until we have data
  if (ready === null) return null
  
  const readyScans = ready && ready !== 'failed' ? ready.scans ?? [] : []
  const readyHref = readyScans.length > 0 ? '/app/leads/checked?why=ready' : '/app/leads/checked'
  
  return (
    <section className="space-y-4">
      {/* The ONE metric that matters: Ready leads */}
      {ready !== 'failed' && ready.ready > 0 && (
        <Link href={readyHref} className="block p-6 rounded-2xl border border-[var(--line)] hover:border-black/30 transition" data-testid="tile-ready">
          <div className="text-5xl font-bold tabular-nums">{ready.ready}</div>
          <div className="text-sm text-[var(--ink-2)] mt-1">Ready to contact</div>
        </Link>
      )}
      
      {/* Recent leads — simple list */}
      {leads && leads.length > 0 && (
        <div className="p-4 rounded-xl border border-[var(--line)]">
          <h3 className="text-sm font-semibold mb-3">Recent leads</h3>
          <ul className="space-y-2 text-sm" data-testid="latest-leads">
            {leads.slice(0, 5).map(l => (
              <li key={l.id} className="flex justify-between items-center">
                <Link className="text-[var(--ink)] hover:underline truncate pr-2" href={`/app/leads?job_id=${l.job_id}`}>{l.company}</Link>
                <span className="text-[var(--ink-3)] shrink-0">{day(l.created_at)}</span>
              </li>
            ))}
          </ul>
          {leads.length > 5 && (
            <Link href="/app/leads?latest=1" className="text-sm text-[var(--ink-2)] hover:text-[var(--ink)] mt-3 inline-block">
              View all →
            </Link>
          )}
        </div>
      )}
      
      {/* Empty state - for new users */}
      {ready !== 'failed' && ready.ready === 0 && (!leads || leads.length === 0) && (
        <p className="text-center text-[var(--ink-2)] py-8">
          No leads yet. Start your first search above.
        </p>
      )}
    </section>
  )
}
