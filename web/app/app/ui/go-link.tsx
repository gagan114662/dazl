'use client'
import Link from 'next/link'
import type { ReactNode } from 'react'
import { SEARCH_FORM_HREF } from '@/lib/search-entry'
import { useSearchFormHref } from '../search-entry-context'

// A next-step link whose address comes from lib/. One that points at the search form (SEARCH_FORM_HREF) is a plain <a>
// to the form that exists here (the home page site is not a route of this app); every other one is an app route.
export default function GoLink({ href, className, testid, children }: { href: string; className?: string; testid?: string; children: ReactNode }) {
  const form = useSearchFormHref()
  // An email address is a plain link: the router has nowhere to take it.
  if (href.startsWith('mailto:')) return <a href={href} className={className} data-testid={testid}>{children}</a>
  return href === SEARCH_FORM_HREF
    ? <a href={form} className={className} data-testid={testid}>{children}</a>
    : <Link href={href} className={className} data-testid={testid}>{children}</Link>
}
