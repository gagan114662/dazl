'use client'
import Link from 'next/link'
import { useEffect, useState } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { closeMobileMenu } from './nav-toggle'
import { Icon, type IconName } from './ui/icons'

// The app's sidebar: Home, then Find (Plays, Leads) and Engage (Campaigns, Outreach, Inbox), with the less-used pages
// under More and Settings at the bottom. Outreach stays in Engage: it is where drafts are approved and sent.
type Item = { href: string; label: string; icon: IconName; match: (p: string, q: URLSearchParams) => boolean }
const HOME: Item = { href: '/app', label: 'Home', icon: 'home', match: p => p === '/app' }
const GROUPS: { title: string; items: Item[] }[] = [
  { title: 'Find', items: [
    // Plays = saved, repeating searches and their schedules; Leads = searching and every run's results.
    // #1043: what dazl knows about your business (profile, Memory, Competitors), editable, with plays built from it
    { href: '/app/business', label: 'Your business', icon: 'spark', match: p => p.startsWith('/app/business') },
    { href: '/app/plays', label: 'Plays', icon: 'plays', match: p => p.startsWith('/app/plays') },
    { href: '/app/leads?latest=1', label: 'Leads', icon: 'leads', match: p => p === '/app/leads' },
  ] },
  { title: 'Engage', items: [
    { href: '/app/outcomes', label: 'Outcomes', icon: 'check', match: p => p.startsWith('/app/outcomes') },
    { href: '/app/campaigns', label: 'Campaigns', icon: 'campaigns', match: p => p.startsWith('/app/campaigns') },
    { href: '/app/outreach', label: 'Outreach', icon: 'outreach', match: p => p.startsWith('/app/outreach') },
    { href: '/app/inbox', label: 'Inbox', icon: 'inbox', match: p => p.startsWith('/app/inbox') },
  ] },
]
const MORE: Item[] = [
  { href: '/app/follow-ups', label: 'Follow-ups', icon: 'followups', match: p => p.startsWith('/app/follow-ups') },
  { href: '/app/social', label: 'Social opportunities', icon: 'social', match: p => p.startsWith('/app/social') },
  { href: '/app/seo', label: 'SEO', icon: 'seo', match: p => p.startsWith('/app/seo') },
  { href: '/app/scorecard', label: 'Scorecard', icon: 'check', match: p => p.startsWith('/app/scorecard') },
]
const PRICING: Item = { href: '/app/billing', label: 'Plans and pricing', icon: 'check', match: p => p === '/app/billing' }
const SETTINGS: Item = { href: '/app/settings', label: 'Settings', icon: 'settings', match: p => p.startsWith('/app/settings') }

function NavLink({ item, p, q }: { item: Item; p: string; q: URLSearchParams }) {
  const on = item.match(p, q)
  return (
    <Link href={item.href} aria-current={on ? 'page' : undefined} onClick={() => closeMobileMenu(document)}
      className={`flex items-center gap-2.5 text-sm px-3 py-2 max-md:min-h-11 rounded-xl transition ${on ? 'bg-[var(--soft)] text-[var(--ink)] font-semibold' : 'text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-black/5'}`}>
      <Icon name={item.icon} className="w-[18px] h-[18px] shrink-0" />{item.label}
    </Link>
  )
}

export default function Nav() {
  const p = usePathname() ?? ''
  const q = useSearchParams() ?? new URLSearchParams()
  const moreOn = MORE.some(i => i.match(p, q))
  const where = `${p}?${q.toString()}`
  // #1834: the More toggle's open state lives in React so the summary can carry button semantics with a true
  // aria-expanded (a bare <summary> is not exposed as a button to screen readers). It starts from the route match;
  // the user can toggle it on the page they are on, and every navigation resets it to the route match — landing
  // on a More page opens it, leaving one closes it, exactly as the controlled <details> did. The look is unchanged.
  const [moreOpen, setMoreOpen] = useState(moreOn)
  const [prevWhere, setPrevWhere] = useState(where)
  if (where !== prevWhere) { setPrevWhere(where); setMoreOpen(moreOn) }
  // the layout (and its menu checkbox) survives client navigation: close the phone menu whenever the page changes (#674)
  useEffect(() => { closeMobileMenu(document) }, [where])
  return (
    <nav aria-label="Main" className="flex flex-col gap-0.5">
      <NavLink item={HOME} p={p} q={q} />
      {GROUPS.map(g => (
        <div key={g.title} className="mt-4">
          <p className="px-3 mb-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-3)]">{g.title}</p>
          {g.items.map(i => <NavLink key={i.href} item={i} p={p} q={q} />)}
        </div>
      ))}
      <details className="mt-4 group" open={moreOpen}>
        <summary role="button" aria-expanded={moreOpen} onClick={e => { e.preventDefault(); setMoreOpen(o => !o) }} className="list-none cursor-pointer flex items-center gap-2.5 text-sm px-3 py-2 max-md:min-h-11 rounded-xl text-[var(--ink-2)] hover:bg-black/5 [&::-webkit-details-marker]:hidden">
          <Icon name="more" className="w-[18px] h-[18px]" />More
        </summary>
        <div className="flex flex-col gap-0.5 mt-0.5">{MORE.map(i => <NavLink key={i.href} item={i} p={p} q={q} />)}</div>
      </details>
      <div className="mt-4"><NavLink item={PRICING} p={p} q={q} /><NavLink item={SETTINGS} p={p} q={q} /></div>
    </nav>
  )
}
