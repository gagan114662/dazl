'use client'
import { Fragment, useEffect, useState } from 'react'
import type { CompanyList, ListedCompany, SiteContacts } from '@/lib/search/company-base'

// #1910: the companies that fit this search, from public business listings, a page at a time, and all of them in one file (#2550).
// Shown apart from the leads: nothing here is ready to contact, and it says so. It appears while the research is still running and
// stays when that research fails.
interface Page { list: CompanyList; offset: number; page_size: number; attribution: string; companies: ListedCompany[] | null; state: 'ok' | 'not_kept' | 'unavailable' }
const POLL_MS = 4000
const words = (kind: string) => kind.replace(/^b2b_/, '').replaceAll('_', ' ')
const number = (n: number) => n.toLocaleString('en')
const pageName = (u: string) => { try { const url = new URL(u); return (url.hostname.replace(/^www\./, '') + url.pathname).replace(/\/$/, '') } catch { return u } }
// The read day is a UTC date (ops/company_base.py), so it is shown as that day wherever the reader is.
const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

// #2550: what the company's own website publishes, each beside the page it is on, so a reader can open that page and check it.
export function OnItsWebsite({ site }: { site: SiteContacts }) {
  if (!site.emails.length && !site.phones.length) return null
  const from = (page: string) => <span className="text-[var(--ink-3)]"> (<a className="underline" href={page} target="_blank" rel="noopener noreferrer nofollow">{pageName(page)}</a>)</span>
  // A phone number is kept on one line: broken across two it reads as two numbers.
  const found = [...site.emails.map(e => <span key={e.address}>{e.address}{from(e.page)}</span>),
    ...site.phones.map(p => <span key={p.number}><span className="whitespace-nowrap">{p.number}</span>{from(p.page)}</span>)]
  return (
    <span className="block text-xs text-[var(--ink-2)]" data-testid="company-site">
      On its website: {found.map((f, i) => <Fragment key={i}>{i > 0 && ' · '}{f}</Fragment>)}{' '}
      <span className="text-[var(--ink-3)]">read {day(site.read)}, not checked</span>
    </span>
  )
}

// The people and addresses the company's own website prints, as dazl read and checked them there (list-team-read.ts).
function OnSite({ company }: { company: ListedCompany }) {
  const { people, emails } = company.team!
  const others = emails.filter(e => !people.some(p => p.email === e))
  if (!people.length && !others.length) return <span className="block text-xs text-[var(--ink-3)]" data-testid="company-team">No names or addresses on the pages dazl read</span>
  return (
    <span className="block text-xs mt-0.5" data-testid="company-team">
      On its website: {people.map(p => [p.name, p.title, p.email].filter(Boolean).join(', ')).join(' · ')}
      {others.length > 0 && <>{people.length > 0 && ' · '}{others.join(', ')}</>}
    </span>
  )
}

// Folded to one line once the search has leads, so the leads are what the first screen shows (#1038); one press opens it.
export default function CompanyListPanel({ jobId, running, folded = false }: { jobId: string; running: boolean; folded?: boolean }) {
  const [opened, setOpened] = useState<boolean | null>(null)
  const [page, setPage] = useState<Page | null>(null)
  const [offset, setOffset] = useState(0)
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined
    const read = async () => {
      let waiting = false
      try {
        const r = await fetch(`/api/scan/companies?job_id=${encodeURIComponent(jobId)}&offset=${offset}`, { signal: AbortSignal.timeout(15000) })
        const j = r.ok ? await r.json() : null
        if (!live) return
        // While the search runs, a shown page is read again: the people on each company's website come in as their sites are read.
        if (j?.list) { setPage(j as Page); setFailed(false); waiting = true } else { waiting = !!j; setFailed(!j && offset > 0) }
      } catch { if (!live) return; waiting = true; setFailed(offset > 0) }
      if (waiting && running) timer = setTimeout(() => void read(), POLL_MS)
    }
    void read()
    return () => { live = false; clearTimeout(timer) }
  }, [jobId, offset, running, attempt])
  if (!page) return null
  const { list, companies } = page, last = Math.min(page.offset + page.page_size, list.kept)
  const busy = !failed && page.offset !== offset, shown = opened ?? !folded
  return (
    <section className={`card mb-6 ${shown ? 'p-5' : 'px-5 py-3'}`} aria-labelledby="company-list-title" data-testid="company-list">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="company-list-title" className="text-lg font-bold tracking-tight">{list.more && 'More than '}{number(list.total)} {list.total === 1 ? 'company fits' : 'companies fit'}{list.places.length > 0 && ` in ${list.places.join('; ')}`}</h2>
        <div className="flex flex-wrap items-center gap-2">
          {companies && list.kept > 0 && <a className="btn-ghost btn-sm" href={`/api/scan/companies/export?job_id=${encodeURIComponent(jobId)}`} download data-testid="company-list-download">Download {number(list.kept)} {list.kept === 1 ? 'company' : 'companies'} (CSV)</a>}
          {folded && <button type="button" className="btn-ghost btn-sm" aria-expanded={shown} aria-controls="company-list-body" onClick={() => setOpened(!shown)}>{shown ? 'Hide companies' : 'Show companies'}</button>}
        </div>
      </div>
      <div id="company-list-body" hidden={!shown}>
      <p className="text-sm text-[var(--ink-2)] mt-1">{list.more && 'This is a large area, so dazl lists the ones that are easiest to reach. '}From public business listings: {number(list.with_website)} with a website, {number(list.with_email)} with a listed email. These are not ready leads. dazl has not checked their listed emails or found a reason to contact them yet{running ? '; it is researching the best ones now' : ''}.{companies?.some(c => c.team) && ' Names and addresses “on its website” are printed on that company’s own pages.'}</p>
      {list.kinds.length > 0 && <p className="text-xs text-[var(--ink-2)] mt-1 [overflow-wrap:anywhere]">Kinds of business: {list.kinds.map(words).join(', ')}</p>}
      {companies ? (
        <ul className="mt-3 divide-y divide-[var(--line)] border-t border-[var(--line)]" aria-busy={busy}>
          {companies.map(c => (
            <li key={c.id} className="py-2 text-sm [overflow-wrap:anywhere]" data-testid="company-row">
              <span className="font-semibold">{c.name}</span>{c.category && <span className="text-[var(--ink-2)]"> · {words(c.category)}</span>}{c.locations > 1 && <span className="text-[var(--ink-2)]"> · {number(c.locations)} locations</span>}
              <span className="block text-xs text-[var(--ink-2)]">
                {[c.address, c.city, c.region?.replace(/^[A-Z]{2}-/, '')].filter(Boolean).join(', ')}
                {c.website && <> · <a className="underline" href={c.website} target="_blank" rel="noopener noreferrer nofollow">{c.own_site ? 'Website' : 'Page'}</a></>}
                {c.listed_phone && <> · {c.listed_phone}</>}
                {c.listed_email && <> · {c.listed_email} (listed, not checked)</>}
              </span>
              {c.site && <OnItsWebsite site={c.site} />}
              {c.team && <OnSite company={c} />}
              {c.sources.length > 0 && <span className="block text-xs text-[var(--ink-3)]">Listed by {c.sources.join(', ')}</span>}
            </li>
          ))}
        </ul>
      ) : <p className="text-sm mt-3" role="status">{page.state === 'not_kept' ? 'This list is no longer kept. Run the search again to rebuild it.' : 'The list can’t be loaded right now.'}</p>}
      {(failed || page.state === 'unavailable') && <p className="text-sm mt-2" role="alert">{failed && 'That page didn’t load. '}<button type="button" className="underline" onClick={() => setAttempt(n => n + 1)}>Try again</button></p>}
      {list.kept > page.page_size && (
        <nav className="flex flex-wrap items-center gap-3 mt-3 text-sm" aria-label="Pages of companies">
          <button type="button" className="btn-ghost btn-sm" disabled={busy || page.offset === 0} onClick={() => setOffset(Math.max(0, page.offset - page.page_size))}>Previous</button>
          <span aria-live="polite">{number(page.offset + 1)} to {number(last)} of {number(list.kept)}</span>
          <button type="button" className="btn-ghost btn-sm" disabled={busy || last >= list.kept} onClick={() => setOffset(page.offset + page.page_size)}>Next</button>
        </nav>
      )}
      <p className="text-xs text-[var(--ink-3)] mt-3">Business listings: <a className="underline" href="https://docs.overturemaps.org/attribution/" target="_blank" rel="noopener noreferrer">{page.attribution}</a>, release {list.release}. Includes data from Meta, Microsoft and Foursquare, merged and filtered by dazl. Area boundaries © <a className="underline" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap contributors</a>.</p>
      </div>
    </section>
  )
}
