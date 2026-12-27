import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { denied } from '@/lib/workspace-access'
import { audit } from '@/lib/audit-route'
import { toCsv } from '@/lib/scan/csv'
import { hasCompanyFirstBudget } from '@/lib/company-first/product-discovery'
import { markedCurrentnessHeldDb } from '@/lib/outreach/currentness'
import { requiredGateHeldForJob } from '@/lib/scan/held-state'
import { accountBrief, briefCsvRows, BRIEF_CSV_COLUMNS, type BriefFact } from '@/lib/brief/account-brief'
import { briefDocx } from '@/lib/brief/docx'
import { briefHtml } from '@/lib/brief/html'
import { ownerGuarded, spendRefused } from '@/lib/llm/owner-guard'
import { subscriptionProvider } from '@/lib/llm/subscription-provider'
import { sameOriginJson } from '@/lib/same-origin'
import { LEAD_QUESTION_MAX, selectBriefFacts } from '@/lib/brief/question'

// GET /api/leads/<id>/brief[?format=csv] (#2350): one saved lead's account brief as a private brief, with a Word document by
// default and a printable page on request. Every statement links the page it came from (lib/brief/account-brief.ts). Nothing is published, shared or
// sent: the file goes only to the member who asked, and the audit trail records that it was made.
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
type Row = {
  company: string; company_domain: string | null; source_kind: string | null; name: string | null; signal: string | null
  signal_kind: string | null; source_url: string | null; evidence_excerpt: string | null; event_date: string | null
  event_date_proof: string | null; review_reason: string | null; human_confirmed_at: number | null
  quarantined_at: number | null; job_id: string; run_budget: string | null
}
const noStore = { 'cache-control': 'no-store' }
const refuse = (status: number, error: string) => NextResponse.json({ error }, { status, headers: noStore })

async function savedBrief(lead: string, tenantId: string, use: 'export' | 'question') {
  if (!/^[a-f0-9]{24}$/.test(lead)) return refuse(404, 'Not found')
  const db = await getDb()
  // #830: a lead of another workspace is not found, the same as one that does not exist
  const row = await db.get<Row>(`SELECT l.company, l.company_domain, l.source_kind, l.name, l.signal, l.signal_kind, l.source_url,
      l.evidence_excerpt, l.event_date, l.event_date_proof, l.review_reason, l.human_confirmed_at, l.quarantined_at,
      j.id AS job_id, j.run_budget FROM leads l JOIN scan_jobs j ON j.id = l.scan_job_id WHERE l.id = ? AND j.user_id = ?`, [lead, tenantId])
  if (!row) return refuse(404, 'Not found')
  // the card's promise for a rejected lead: kept with its evidence, never drafted, sent or exported
  if (row.quarantined_at != null) return refuse(409, 'This lead was rejected, so dazl does not make a brief of it. Undo the rejection on the lead card first.')
  const now = new Date()
  const companyFirst = hasCompanyFirstBudget(row.run_budget)
  if (companyFirst && db.kind !== 'sqlite') return refuse(503, 'Company First currentness cannot be verified on this database. No brief was made.')
  let gateHeld: boolean
  try {
    const held = await requiredGateHeldForJob(db, tenantId, row.job_id, [lead])
    gateHeld = held.has(lead)
    // a company-first search shows only leads that pass its current checks; the brief keeps the same line as the CSV export
    if (companyFirst && await markedCurrentnessHeldDb(db, tenantId, row.job_id, lead, now, held))
      return refuse(409, 'This lead is held by its search\'s checks, so dazl does not make a brief of it.')
  } catch { return refuse(503, 'dazl could not read this lead\'s checks, so no brief was made. Try again in a minute.') }
  const facts = await db.all<BriefFact>(`SELECT e.kind, e.connector, e.value, e.label, e.source_url, e.retrieved_at FROM lead_enrichments e
      WHERE e.lead_id = ? AND e.tenant_id = ? ORDER BY e.insert_seq`, [lead, tenantId])
  // An excerpt can come from the right page without saying why the lead matched.
  const briefLead = use === 'question' ? { ...row, evidence_excerpt: null } : row
  return { db, now, brief: accountBrief(briefLead, facts, { gateHeld, now }) }
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ lead: string }> }) {
  const { lead } = await params
  const user = await requireUser()
  if (!user) return refuse(401, 'Not signed in')
  const no = denied(user, 'export'); if (no) return no
  const format = req.nextUrl.searchParams.get('format') ?? 'docx'
  if (format !== 'docx' && format !== 'csv' && format !== 'print') return refuse(400, 'format must be docx, csv or print')
  const saved = await savedBrief(lead, user.tenantId, 'export')
  if (saved instanceof NextResponse) return saved
  const { brief, now } = saved
  await audit(user, req, { action: 'export.brief', resource: 'lead', id: lead, summary: { format, statements: brief.statements.length, left_out: brief.leftOutNoSource + brief.leftOutUnconfirmed } })
  const name = `dazl-brief-${brief.company.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || lead}`
  const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
  if (format === 'print') return new NextResponse(briefHtml(brief, lead), {
    headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'" },
  })
  if (format === 'csv') return new NextResponse(toCsv(briefCsvRows(brief), BRIEF_CSV_COLUMNS), {
    headers: { ...headers, 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}.csv"` },
  })
  return new NextResponse(new Uint8Array(briefDocx(brief, now)), {
    headers: { ...headers, 'content-type': DOCX, 'content-disposition': `attachment; filename="${name}.docx"` },
  })
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ lead: string }> }) {
  const user = await requireUser()
  if (!user) return refuse(401, 'Not signed in')
  const no = denied(user, 'operate'); if (no) return no
  if (!sameOriginJson(req)) return refuse(400, 'This question must come from dazl.')
  const body = await req.json().catch(() => null)
  const question = typeof body?.question === 'string' ? body.question.trim() : ''
  if (!question || question.length > LEAD_QUESTION_MAX) return refuse(400, `Enter a question of up to ${LEAD_QUESTION_MAX} characters.`)
  const { lead } = await params
  const saved = await savedBrief(lead, user.tenantId, 'question')
  if (saved instanceof NextResponse) return saved
  try {
    const model = ownerGuarded(saved.db, user.tenantId, subscriptionProvider)
    const facts = await selectBriefFacts(question, saved.brief.statements, prompt => model.complete!('', prompt, undefined, 128))
    return NextResponse.json({ facts }, { headers: noStore })
  } catch (error) {
    if (spendRefused(error)) return refuse(429, 'Your workspace AI limits did not allow this question.')
    return refuse(503, 'dazl could not answer this question right now.')
  }
}
