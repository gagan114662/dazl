import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { tenantReadDenied } from '@/lib/tenant/read-denial'
import { sameOriginJson } from '@/lib/same-origin'
import { denied } from '@/lib/workspace-access'
import { readCompanyList } from '@/lib/scan/company-list-store'
import { companyPage } from '@/lib/search/company-base'
import { enrichKey, pickGaps, readEnrich, stage2Config, startEnrich, tenantKey, verifyLeads, type VerifiedLead } from '@/lib/search/stage2'

// Stage 2 of one search (lib/search/stage2.ts). POST asks the worker about the list's best companies, once for a search; GET
// says how that went, with only the fields this app proved on their pages. The search and its list never depend on it.
const JOB = /^[a-f0-9]{24}$/
const proven = new Map<string, VerifiedLead[]>() // by tenant-and-search key, so polling does not read the pages again

async function search(tenantId: string, jobId: string) {
  if (!JOB.test(jobId)) return undefined
  const db = await getDb(), found = await readCompanyList(db, tenantId, jobId)
  if (!found) return undefined
  const row = await db.get<{ query: string | null }>('SELECT query FROM scan_jobs WHERE id = ? AND user_id = ?', [jobId, tenantId])
  return { ...found, request: row?.query ?? '' }
}

export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const jobId = req.nextUrl.searchParams.get('job_id') ?? '', found = await search(user.tenantId, jobId)
  if (!found) return tenantReadDenied('Not found')
  const config = stage2Config(user.tenantId), request = found.request
  if (!config) return NextResponse.json({ state: 'off', request })
  const key = enrichKey(user.tenantId, jobId), run = await readEnrich(config, key)
  if (run.state !== 'done') return NextResponse.json({ state: run.state, request })
  let leads = proven.get(key)
  if (!leads) {
    leads = await verifyLeads(run.leads ?? [], run.companies ?? [])
    if (proven.size >= 200) proven.delete(proven.keys().next().value!)
    proven.set(key, leads)
    console.info(JSON.stringify({ type: 'stage2_done', job_id: jobId, asked: run.companies?.length ?? 0, proven: leads.length, turns: run.turns, cost_usd: run.cost_usd }))
  }
  return NextResponse.json({ state: 'done', request, leads })
}

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 })
  const no = denied(user, 'operate'); if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const body = await req.json().catch(() => null)
  if (typeof body?.job_id !== 'string' || !JOB.test(body.job_id)) return NextResponse.json({ error: 'Bad request' }, { status: 400 })
  const found = await search(user.tenantId, body.job_id), config = stage2Config(user.tenantId)
  if (!found || !config) return tenantReadDenied('Not found')
  if (!found.list || found.running) return NextResponse.json({ error: 'This search has no finished company list yet.' }, { status: 409 })
  const best = await companyPage(found.list.id, 0).catch(() => null)
  const companies = pickGaps(best ?? [])
  if (!companies.length) return NextResponse.json({ state: best ? 'none' : 'unavailable' })
  const run = await startEnrich(config, { key: enrichKey(user.tenantId, body.job_id), tenant: tenantKey(user.tenantId), request: found.request, companies })
  return NextResponse.json({ state: run.state }, { status: run.state === 'running' || run.state === 'done' ? 202 : 200 })
}
