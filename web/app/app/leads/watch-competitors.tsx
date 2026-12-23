'use client'
// #1588: a weekly play may name up to five competitors' LinkedIn pages. After each run, the user's own dazl Connect reads who
// commented on the posts they wrote in the last 30 days (lib/linkedin-tasks/engagers.ts); without it nothing is read.
import { useState } from 'react'
import { MAX_COMPETITOR_TARGETS } from '@/lib/linkedin-tasks/competitor-targets'

// The refusals POST /api/watch gives for competitor links (app/api/watch/route.ts), in words.
export const COMPETITOR_REFUSALS: Record<string, string> = {
  invalid_target: 'Each competitor must be a LinkedIn company page or profile link, such as https://www.linkedin.com/company/name/.',
  too_many_targets: `Name at most ${MAX_COMPETITOR_TARGETS} competitors.`,
  confirm_competitor_targets: 'Tick the box to confirm these are your competitors or experts.',
}

export default function WatchCompetitors({ connected, onWatch }: { connected: boolean | null; onWatch: (extra: Record<string, unknown>) => void }) {
  const [text, setText] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const links = text.split(/\s+/).filter(Boolean)
  return (
    <div className="mt-2 flex flex-col gap-2 text-xs" data-testid="watch-competitors">
      <label className="flex flex-col gap-1">
        <span>Competitors on LinkedIn (optional): up to {MAX_COMPETITOR_TARGETS} company pages or profiles, one per line. After each weekly run, dazl Connect reads who commented on the posts they wrote in the last 30 days that the run found.</span>
        <textarea className="field w-full min-h-11" rows={2} value={text} onChange={e => setText(e.target.value)} placeholder="https://www.linkedin.com/company/..." data-testid="competitor-targets" />
      </label>
      {links.length > 0 && <label className="flex gap-2 items-center min-h-11">
        <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} data-testid="competitor-targets-confirm" />
        <span>These are my competitors or experts in my field.</span>
      </label>}
      {connected === false && <p data-testid="competitor-connect">Connect LinkedIn to use this signal. <a className="underline underline-offset-2 inline-flex items-center min-h-11" href="/app/settings#linkedin-reading">Connect in Settings</a></p>}
      <div className="flex items-center gap-3">
        <button className="underline text-[#111] text-xs" onClick={() => onWatch(links.length ? { competitor_targets: links, competitor_targets_confirmed: confirmed } : {})}>Watch this weekly</button>
      </div>
    </div>
  )
}
