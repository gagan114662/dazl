'use client'
import { useEffect, useState } from 'react'
import type { SearchesThisMonth } from '@/lib/billing/searches-this-month'
import { costText, monthSummary, resetText, resultText, startedText, searchUseText } from '@/lib/billing/searches-this-month-copy'

// #2340: what used this workspace's searches this month, one row per search, from GET /api/usage/searches. It sits in Settings >
// Plan's closed group (owner decision 2026-12-12: only the plan, account and email panels show before anything is opened).
const FIRST = 10

export default function SearchesPanel() {
  const [m, setM] = useState<SearchesThisMonth | null>(null)
  const [failed, setFailed] = useState(false)
  const [all, setAll] = useState(false)
  useEffect(() => {
    let stop = false
    void fetch('/api/usage/searches').then(r => (r.ok ? r.json() : null)).then((j: SearchesThisMonth | null) => { if (!stop) { if (j) setM(j); else setFailed(true) } }).catch(() => { if (!stop) setFailed(true) })
    return () => { stop = true }
  }, [])
  if (failed) return <div className="card p-6 mb-4" data-testid="searches-panel"><p role="alert" className="text-sm">Could not load this month&apos;s searches. Reload the page to try again.</p></div>
  if (!m) return <div className="card p-6 mb-4" data-testid="searches-panel"><p role="status" className="text-sm text-[#555]">Loading this month&apos;s searches…</p></div>
  const shown = all ? m.searches : m.searches.slice(0, FIRST)
  return (
    <div className="card p-6 mb-4" data-testid="searches-panel">
      <h3 className="font-semibold mb-2">This month&apos;s searches</h3>
      <p className="text-sm mb-1" data-testid="searches-summary">{monthSummary(m)}</p>
      <p className="text-[#555] text-sm mb-4" data-testid="searches-reset">{resetText(m)} Amounts are what Dazl recorded for each search, not an invoice.</p>
      {shown.length > 0 && (
        <ul className="flex flex-col gap-3" data-testid="searches-list">
          {shown.map(s => {
            const use = searchUseText(s, m.allowance), cost = costText(s)
            return (
              <li key={s.id} className="text-sm border-t border-[var(--line)] pt-3" data-testid="searches-row">
                <p className="flex flex-wrap gap-x-2">
                  <span className="font-medium">{new Date(s.at * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
                  <span>{startedText(s)}</span>
                  <span>·</span>
                  <span data-testid="searches-result">{resultText(s)}</span>
                </p>
                {use && <p className="text-[#555]" data-testid="searches-use">{use}</p>}
                {cost && <p className="text-[#555]" data-testid="searches-cost">{cost}</p>}
                <a className="underline underline-offset-4 inline-flex items-center min-h-11" href={`/app/leads?job_id=${encodeURIComponent(s.id)}`}>Open this search</a>
              </li>
            )
          })}
        </ul>
      )}
      {!all && m.searches.length > FIRST && <button className="btn-ghost mt-3" onClick={() => setAll(true)} data-testid="searches-all">Show all {m.searches.length} searches</button>}
      {all && m.more && <p className="text-[#555] text-sm mt-3">Older searches from this month are in Leads.</p>}
    </div>
  )
}
