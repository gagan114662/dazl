import { NextRequest, NextResponse } from 'next/server'
import { getDb } from '@/lib/db/client'
import { sameOriginJson } from '@/lib/same-origin'
import { saveCompanyRenewal } from '@/lib/scan/company-renewal'
import { interactiveScanDb, requireUser } from '@/lib/scan/service'
import { denied } from '@/lib/workspace-access'

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Sign in again before saving this renewal.' }, { status: 401 })
  const no = denied(user, 'operate')
  if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad origin' }, { status: 403 })
  const body: unknown = await req.json().catch(() => null)
  const fields = body && typeof body === 'object' ? body as Record<string, unknown> : null
  if (typeof fields?.domain !== 'string') return NextResponse.json({ error: 'Enter a company to save a renewal.' }, { status: 400 })
  if (user.tenantId !== fields.tenantId) {
    return NextResponse.json({ error: 'Your active workspace changed. Reload this page before saving.' }, { status: 409 })
  }
  const result = await saveCompanyRenewal(await getDb(), user, fields.domain, fields.renewalDate, interactiveScanDb)
  if ('error' in result) return NextResponse.json({ error: result.error }, { status: result.status })
  return NextResponse.json(result)
}
