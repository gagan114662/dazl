'use client'
import { discoverHeat, discoverHotSignal, discoverLikelyReady, discoverProfileFit, discoverRoleUnconfirmed, notBuyerLabel, LIKELY_READY_LABEL, PROFILE_FIT_LABEL, type DiscoverStateLead } from '@/lib/discover/card'
export function LeadHeatBadge({lead}:{lead:DiscoverStateLead}) {
 const heat=discoverHeat(lead),signal=discoverHotSignal(lead)
 // Their own pills, never the verified one: a contact whose role no source confirms, or an address that was worked out, not read.
 if(!heat&&!lead.quarantined_at&&discoverRoleUnconfirmed(lead))return <span data-testid="lead-role-unconfirmed" className="pill mr-2 mb-2">{notBuyerLabel(lead)}</span>
 if(!heat)return discoverLikelyReady(lead)?<span data-testid="lead-likely-ready" className="pill mr-2 mb-2">{LIKELY_READY_LABEL}</span>:null
 const cls='pill pill-mint mr-2 mb-2'
 // Ready on the qualify step's grade alone, with no dated reason: said so, so nobody reads it as timely.
 if(heat==='READY'&&discoverProfileFit(lead))return <span data-testid="lead-profile-fit" className={cls}>{PROFILE_FIT_LABEL}</span>
 return signal ? <a data-testid="lead-heat" className={cls+' underline'} href={signal.source_url} target="_blank" rel="noopener noreferrer nofollow">HOT · {signal.label} · {signal.date}</a>
  : <span data-testid="lead-heat" className={cls}>{heat==='HOT'?'HOT':'Ready to contact'}{heat==='HOT'&&lead.event_date?` · ${lead.event_date}`:''}</span>
}
