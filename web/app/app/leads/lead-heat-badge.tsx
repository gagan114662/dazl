'use client'
import { discoverHeat, discoverHotSignal, discoverLikelyReady, discoverRoleUnconfirmed, LIKELY_READY_LABEL, ROLE_UNCONFIRMED_LABEL, type DiscoverStateLead } from '@/lib/discover/card'
export function LeadHeatBadge({lead}:{lead:DiscoverStateLead}) {
 const heat=discoverHeat(lead),signal=discoverHotSignal(lead)
 // Their own pills, never the verified one: a contact whose role no source confirms, or an address that was worked out, not read.
 if(!heat&&!lead.quarantined_at&&discoverRoleUnconfirmed(lead))return <span data-testid="lead-role-unconfirmed" className="pill mr-2 mb-2">{ROLE_UNCONFIRMED_LABEL}</span>
 if(!heat)return discoverLikelyReady(lead)?<span data-testid="lead-likely-ready" className="pill mr-2 mb-2">{LIKELY_READY_LABEL}</span>:null
 const cls='pill pill-mint mr-2 mb-2'
 return signal ? <a data-testid="lead-heat" className={cls+' underline'} href={signal.source_url} target="_blank" rel="noopener noreferrer nofollow">HOT · {signal.label} · {signal.date}</a>
  : <span data-testid="lead-heat" className={cls}>{heat==='HOT'?'HOT':'Ready to contact'}{heat==='HOT'&&lead.event_date?` · ${lead.event_date}`:''}</span>
}
