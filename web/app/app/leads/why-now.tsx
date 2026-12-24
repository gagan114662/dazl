'use client'
import type { ReactNode } from 'react'
import { Icon } from '../ui/icons'
import { plainResearchText } from './plain-research-text'
import type { WhyNow } from '@/lib/scan/why-now'

// #2609: the lead's reason, its date, the page that proves it and its score, and what the search asked for that the proof does not
// show. children: more provenance for the same row (the website check).
export function WhyNowLine({ w, children }: { w: WhyNow; children?: ReactNode }) {
  return <div data-testid="why-now">
    <p className="mt-3 text-xs flex flex-wrap gap-2 items-center">
      {w.kind && <><span className="pill pill-mint" data-testid="why-now-kind">{w.kind}</span><span className="sr-only"> · </span></>}
      <span className="pill pill-plain" data-testid="why-now-score">{w.score}</span>
    </p>
    <p className="mt-2 font-semibold text-[15px] leading-snug break-words" data-testid="why-now-claim">{plainResearchText(w.claim) ?? 'The event details need checking.'}</p>
    <p className="text-xs mt-2 flex flex-wrap gap-2 items-center">
      <a className="pill pill-plain hover:border-[var(--ink-3)] min-h-11" href={w.proof.url} target="_blank" rel="noopener noreferrer nofollow" data-testid="why-now-proof"><Icon name="link" className="w-3 h-3" />Proof: {w.proof.host}</a>
      <span className="sr-only"> · </span><span className="pill pill-plain" data-testid="why-now-date"><Icon name="calendar" className="w-3 h-3" />{w.date}</span>
      {children}
    </p>
    {w.missing.map(m => <p key={m} className="text-xs text-[var(--ink-2)] mt-1" data-testid="why-now-missing">{m}</p>)}
  </div>
}
