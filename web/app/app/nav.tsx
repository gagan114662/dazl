'use client'
import Link from 'next/link'
import { useEffect } from 'react'
import { usePathname, useSearchParams } from 'next/navigation'
import { closeMobileMenu } from './nav-toggle'
import { Icon, type IconName } from './ui/icons'

// Jobs-style navigation: 3 items max. Radical simplicity.
// Everything else is accessible via direct URL but not shown in nav.
type Item = { href: string; label: string; icon: IconName; match: (p: string) => boolean }

// The core items for lead finding workflow:
// 1. Search - start finding leads
// 2. Leads - see your results  
// 3. Plays - manage saved searches/automations
// 4. Settings - configure your account
const NAV_ITEMS: Item[] = [
  { href: '/app', label: 'Search', icon: 'home', match: p => p === '/app' },
  { href: '/app/leads?latest=1', label: 'Leads', icon: 'leads', match: p => p === '/app/leads' || p.startsWith('/app/leads/') },
  { href: '/app/plays', label: 'Plays', icon: 'plays', match: p => p.startsWith('/app/plays') },
  { href: '/app/settings', label: 'Settings', icon: 'settings', match: p => p.startsWith('/app/settings') },
]

function NavLink({ item, p }: { item: Item; p: string }) {
  const on = item.match(p)
  return (
    <Link href={item.href} aria-current={on ? 'page' : undefined} onClick={() => closeMobileMenu(document)}
      className={`flex items-center gap-3 text-[15px] px-3 py-2.5 max-md:min-h-11 rounded-xl transition ${on ? 'bg-[var(--soft)] text-[var(--ink)] font-semibold' : 'text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-black/5'}`}>
      <Icon name={item.icon} className="w-5 h-5 shrink-0" />{item.label}
    </Link>
  )
}

export default function Nav() {
  const p = usePathname() ?? ''
  const q = useSearchParams() ?? new URLSearchParams()
  const where = `${p}?${q.toString()}`
  
  // Close mobile menu on navigation
  useEffect(() => { closeMobileMenu(document) }, [where])
  
  return (
    <nav aria-label="Main" className="flex flex-col gap-1">
      {NAV_ITEMS.map(item => <NavLink key={item.href} item={item} p={p} />)}
    </nav>
  )
}
