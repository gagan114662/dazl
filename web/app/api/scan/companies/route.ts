import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { tenantReadDenied } from '@/lib/tenant/read-denial'
import { readCompanyList } from '@/lib/scan/company-list-store'
import { companyPage, LIST_ATTRIBUTION, LIST_PAGE } from '@/lib/search/company-base'

// #1910: one page of the companies that fit a search, as public directories list them. Read only, and scoped to the account:
// another account's search answers exactly like one that does not exist. Never more than one page of companies at a time.
export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const jobId = req.nextUrl.searchParams.get('job_id') ?? '', asked = req.nextUrl.searchParams.get('offset') ?? '0'
  const found = /^[a-f0-9]{24}$/.test(jobId) ? await readCompanyList(await getDb(), user.tenantId, jobId) : undefined
  if (!found) return tenantReadDenied('Not found')
  if (!/^\d{1,6}$/.test(asked)) return NextResponse.json({ error: 'Bad offset' }, { status: 400 })
  const { list, running } = found, offset = Number(asked)
  if (!list) return NextResponse.json({ list: null, running })
  const page = { list, running, offset, page_size: LIST_PAGE, attribution: LIST_ATTRIBUTION }
  // The counts are ours and are always shown; the companies come from the search host, which can be away for a while.
  try {
    const companies = offset < list.kept ? await companyPage(list.id, offset) : []
    return NextResponse.json({ ...page, companies, state: companies ? 'ok' : 'not_kept' })
  } catch { return NextResponse.json({ ...page, companies: null, state: 'unavailable' }) }
}
