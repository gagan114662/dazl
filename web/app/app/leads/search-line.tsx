import { searchLabel } from './search-label.ts'

// #1601: the search's own line on the Leads page. One clean line; when it leaves anything out, the saved search in
// full sits in a native disclosure under it, so it opens by keyboard and is announced by a screen reader.
export function SearchLine({ query, profile }: { query: string; profile?: Parameters<typeof searchLabel>[1] }) {
  const { text, full } = searchLabel(query, profile)
  if (!text) return null
  return <>
    <p data-testid="result-audience" className="result-audience"><span>Search</span> {text}</p>
    {full && <details data-testid="result-audience-full" className="text-xs text-[var(--ink-2)] mb-2">
      <summary className="cursor-pointer underline w-fit">Show full search</summary>
      <p className="mt-1 whitespace-pre-wrap break-words">{full}</p>
    </details>}
  </>
}
