import { NextRequest, NextResponse } from 'next/server'
import { sameOriginJson } from '@/lib/same-origin'
import { saveCompanyDeal } from '@/lib/scan/company-deal'
import { interactiveScanDb, requireUser } from '@/lib/scan/service'
import { denied } from '@/lib/workspace-access'

export async function POST(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.json({ error: 'Sign in again before saving this deal.' }, { status: 401 })
  const no = denied(user, 'operate')
  if (no) return no
  if (!sameOriginJson(req)) return NextResponse.json({ error: 'Bad origin' }, { status: 403 })
  const body: unknown = await req.json().catch(() => null)
  const fields = body && typeof body === 'object' ? body as Record<string, unknown> : null
  if (typeof fields?.domain !== 'string') return NextResponse.json({ error: 'Enter a company to save a deal.' }, { status: 400 })
  if (user.tenantId !== fields.tenantId) {
    return NextResponse.json({ error: 'Your active workspace changed. Reload this page before saving.' }, { status: 409 })
  }
  const result = await saveCompanyDeal(interactiveScanDb(), user, fields.domain, fields)
  if ('error' in result) {
    const { status, ...body } = result
    return NextResponse.json(body, { status })
  }
  return NextResponse.json(result)
}
