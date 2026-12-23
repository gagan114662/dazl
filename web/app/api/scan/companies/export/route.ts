import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { tenantReadDenied } from '@/lib/tenant/read-denial'
import { readCompanyList } from '@/lib/scan/company-list-store'
import { companyRows, LIST_ATTRIBUTION, type ListedCompany } from '@/lib/search/company-base'
import { csvHead, csvLines, type CsvColumn } from '@/lib/scan/csv'
import { audit } from '@/lib/audit-route'
import { denied } from '@/lib/workspace-access'

// #2550 step 1: every company a search's list keeps, in one file: not the page on screen, and not only the companies research reached.
// They are public business listings, never leads on that alone. Their listed emails and phones are unchecked; an email or phone "on its
// website" was read from a page of the company's own site and is not checked either; the file says which page and on what day.
const COLUMNS: CsvColumn[] = [
  { key: 'name', label: 'Company' },
  { key: 'category', label: 'Kind of Business (as listed)' },
  { key: 'website', label: 'Website' },
  { key: 'website_is', label: 'Website Is (the company\'s own site, or a page about it on another site)' },
  { key: 'listed_email', label: 'Listed Email (from public business listings, not checked)' },
  { key: 'listed_phone', label: 'Listed Phone (from public business listings, not checked)' },
  { key: 'site_email', label: 'Email on Its Website (at its own domain, as the page shows it, not checked)' },
  { key: 'site_email_pages', label: 'Email Found On (one page for each email, in order)' },
  { key: 'site_phone', label: 'Phone on Its Website (as the page shows it, not checked)' },
  { key: 'site_phone_pages', label: 'Phone Found On (one page for each phone, in order)' },
  { key: 'site_read', label: 'Website Read On' },
  { key: 'address', label: 'Address' },
  { key: 'city', label: 'City' },
  { key: 'region', label: 'Region' },
  { key: 'country', label: 'Country' },
  { key: 'locations', label: 'Locations' },
  { key: 'sources', label: 'Listed By' },
  { key: 'id', label: 'Listing ID' },
  { key: 'data', label: 'Data' },
]

export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'export'); if (no) return no
  const jobId = req.nextUrl.searchParams.get('job_id') ?? ''
  const found = /^[a-f0-9]{24}$/.test(jobId) ? await readCompanyList(await getDb(), user.tenantId, jobId) : undefined
  if (!found) return tenantReadDenied('Not found')
  const { list } = found
  if (!list) return NextResponse.json({ error: 'no_company_list' }, { status: 404 })
  const data = `${LIST_ATTRIBUTION}, release ${list.release}`
  const lines = (page: ListedCompany[]) => csvLines(page.map(c => ({ ...c, data, sources: c.sources.join(', '),
    website_is: c.website ? c.own_site ? 'its own site' : 'a page on another site' : '',
    site_email: c.site?.emails.map(e => e.address).join('; '), site_phone: c.site?.phones.map(p => p.number).join('; '),
    site_email_pages: c.site?.emails.map(e => e.page).join('; '), site_phone_pages: c.site?.phones.map(p => p.page).join('; '), site_read: c.site?.read })), COLUMNS)
  // The first rows are read before the file begins, so a list the host no longer keeps, or a host that is away, gets its own answer.
  let rows: AsyncGenerator<ListedCompany[], void> | undefined, first: ListedCompany[] = []
  if (list.kept > 0) {
    const found = await companyRows(list.id).catch(() => undefined)
    if (found === null) return NextResponse.json({ error: 'list_not_kept' }, { status: 410 })
    const next = await found?.next().catch(() => undefined)
    if (!next || next.done) return NextResponse.json({ error: 'company_list_unavailable' }, { status: 503 })
    rows = found
    first = next.value.slice(0, list.kept)
  }
  let sent = first.length
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(out) { out.enqueue(encoder.encode(csvHead(COLUMNS) + lines(first))) },
    // A host that breaks off, or holds fewer companies than the list, errors the stream: the download then breaks in the browser
    // instead of arriving shorter than the list.
    async pull(out) {
      if (sent >= list.kept) { await rows?.return(); return out.close() }
      const next = await rows?.next().catch(() => undefined)
      if (!next || next.done) {
        console.warn(JSON.stringify({ type: 'company_export_broken', job_id: jobId, offset: sent, kept: list.kept }))
        throw new Error('company_list_unavailable')
      }
      const part = next.value.slice(0, list.kept - sent)
      sent += part.length
      out.enqueue(encoder.encode(lines(part)))
    },
    async cancel() { await rows?.return() },
  })
  await audit(user, req, { action: 'export.companies', resource: 'scan_job', id: jobId, summary: { kept: list.kept } })
  return new Response(body, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="dazl-companies-${jobId}.csv"`, 'cache-control': 'no-store' } })
}
