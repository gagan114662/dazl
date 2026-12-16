'use client'
import { NEW_SEARCH_LABEL } from '@/lib/search-entry'
import { Icon } from './ui/icons'
import { useSearchFormHref } from './search-entry-context'

// The app's one way to start a search: a link to the home page's form (lib/search-entry.ts), or, where the home page
// site is not in front of this app, to the search box on Leads. A plain <a>: the home page is not a route of this app,
// so the browser has to load it.
export default function NewSearchLink({ className = 'btn-primary btn-sm', testid = 'new-search' }: { className?: string; testid?: string }) {
  return <a href={useSearchFormHref()} className={className} data-testid={testid}><Icon name="arrow" className="w-4 h-4" />{NEW_SEARCH_LABEL}</a>
}
