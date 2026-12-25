'use client'
import { discoverHeat, discoverHotSignal, discoverLikelyReady, discoverNotReady, discoverOwnerInbox, discoverProfileFit, discoverRoleUnconfirmed, isDiscoverLead, notBuyerLabel, LIKELY_READY_LABEL, PROFILE_FIT_LABEL, SHARED_INBOX_LABEL, type DiscoverStateLead } from '@/lib/discover/card'
export function LeadHeatBadge({lead, badgeOnly}:{lead:DiscoverStateLead; badgeOnly?: boolean}) {
 const heat=discoverHeat(lead),signal=discoverHotSignal(lead)
 // Their own pills, never the verified one: a contact whose role no source confirms, or an address that was worked out, not read.
 if(!heat&&!lead.quarantined_at&&discoverRoleUnconfirmed(lead))return <span data-testid="lead-role-unconfirmed" className="pill mr-2 mb-2">{notBuyerLabel(lead)}</span>
 if(!heat) {
  if(discoverLikelyReady(lead))return <span data-testid="lead-likely-ready" className="pill mr-2 mb-2">{LIKELY_READY_LABEL}</span>
  const hold = !badgeOnly && isDiscoverLead(lead) ? discoverNotReady(lead) : null
  if (!hold) return null
  const label = hold.charAt(0).toUpperCase() + hold.slice(1)
  return <span className="block whitespace-normal [overflow-wrap:anywhere] text-xs text-[var(--ink-2)]">{label}</span>
 }
 const cls='pill pill-mint mr-2 mb-2'
 // #2704: Ready at the shared inbox beside a named owner, said on the card's pill so nobody reads it as the owner's own address.
 // Card only: the list's fixed-width status cell already cuts a dated HOT pill, so a longer one there hides the words.
 const inbox=badgeOnly&&discoverOwnerInbox(lead)?` · ${SHARED_INBOX_LABEL}`:''
 // Ready on the qualify step's grade alone, with no dated reason: said so, so nobody reads it as timely.
 if(heat==='READY'&&discoverProfileFit(lead))return <span data-testid="lead-profile-fit" className={cls}>{PROFILE_FIT_LABEL}{inbox}</span>
 return signal ? <a data-testid="lead-heat" className={cls+' underline'} href={signal.source_url} target="_blank" rel="noopener noreferrer nofollow">HOT · {signal.label} · {signal.date}{inbox}</a>
  : <span data-testid="lead-heat" className={cls}>{heat==='HOT'?'HOT':'Ready to contact'}{heat==='HOT'&&lead.event_date?` · ${lead.event_date}`:''}{inbox}</span>
}
