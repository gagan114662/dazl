'use client'
import { discoverHeat, discoverHotSignal, type DiscoverStateLead } from '@/lib/discover/card'
export function LeadHeatBadge({lead}:{lead:DiscoverStateLead}) {
 const heat=discoverHeat(lead),signal=discoverHotSignal(lead)
 if(!heat)return null
 const cls='pill pill-mint mr-2 mb-2'
 return signal ? <a data-testid="lead-heat" className={cls+' underline'} href={signal.source_url} target="_blank" rel="noopener noreferrer nofollow">HOT · {signal.label} · {signal.date}</a>
  : <span data-testid="lead-heat" className={cls}>{heat==='HOT'?'HOT':'Ready to contact'}{heat==='HOT'&&lead.event_date?` · ${lead.event_date}`:''}</span>
}
