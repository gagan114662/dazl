import { NEW_SEARCH_LABEL, SEARCH_FORM_HREF } from '@/lib/search-entry'
import { Icon } from './ui/icons'

// The app's one way to start a search: a link to the home page's form (lib/search-entry.ts). A plain <a>: the home page
// is not a route of this app, so the browser has to load it.
export default function NewSearchLink({ className = 'btn-primary btn-sm', testid = 'new-search' }: { className?: string; testid?: string }) {
  return <a href={SEARCH_FORM_HREF} className={className} data-testid={testid}><Icon name="arrow" className="w-4 h-4" />{NEW_SEARCH_LABEL}</a>
}
