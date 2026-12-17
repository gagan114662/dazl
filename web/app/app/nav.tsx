'use client'
import Link from 'next/link'
import { useEffect } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { closeMobileMenu } from './nav-toggle'
import { Icon, type IconName } from './ui/icons'

// The app's sidebar: four places and nothing else (owner decision 2026-12-12). Search is the one field that starts a
// search; Leads is every search's results; Inbox is the replies; Settings holds the plan, the account and the email
// connection. No group headings, no More, no separate plans link: plans are inside Settings.
type Item = { href: string; label: string; icon: IconName; match: (p: string) => boolean }
export const NAV_ITEMS: Item[] = [
  { href: '/app', label: 'Search', icon: 'search', match: p => p === '/app' },
  { href: '/app/leads?latest=1', label: 'Leads', icon: 'leads', match: p => p.startsWith('/app/leads') },
  { href: '/app/inbox', label: 'Inbox', icon: 'inbox', match: p => p.startsWith('/app/inbox') },
  { href: '/app/settings', label: 'Settings', icon: 'settings', match: p => p.startsWith('/app/settings') || p === '/app/billing' },
]

function NavLink({ item, p }: { item: Item; p: string }) {
  const on = item.match(p)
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
  const where = `${p}?${q.toString()}`
  // the layout (and its menu checkbox) survives client navigation: close the phone menu whenever the page changes (#674)
  useEffect(() => { closeMobileMenu(document) }, [where])
  return (
    <nav aria-label="Main" className="flex flex-col gap-0.5">
      {NAV_ITEMS.map(item => <NavLink key={item.href} item={item} p={p} />)}
    </nav>
  )
}
