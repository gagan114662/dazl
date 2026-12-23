import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { completeMicrosoftSignIn, MicrosoftSignInError } from '@/lib/email/microsoft-sign-in'
import { captureError } from '@/lib/ops/errors'
import { requestIdOf } from '@/lib/ops/request-log'
import { audit } from '@/lib/audit-route'
import { denied } from '@/lib/workspace-access'

// Microsoft's return from its sign-in page (Refs #2402). Settings shows what happened from the one word in ?microsoft=:
// connected (sending and reading), send_only (the incoming server refused), or why nothing was saved.
export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.redirect(new URL('/sign-in', process.env.PUBLIC_BASE_URL || req.url))
  const no = denied(user, 'configure'); if (no) return no
  const back = (r: string) => NextResponse.redirect(new URL(`/app/settings?microsoft=${r}#gmail`, process.env.PUBLIC_BASE_URL || req.url))
  const code = req.nextUrl.searchParams.get('code')
  const state = req.nextUrl.searchParams.get('state')
  if (req.nextUrl.searchParams.get('error') || !code || !state) return back('denied')
  try {
    const connected = await completeMicrosoftSignIn(await getDb(), user.tenantId, code, state)
    await audit(user, req, { action: 'credential.saved', resource: 'microsoft_mailbox', id: connected.id })
    return back(connected.reading ? 'connected' : 'send_only')
  } catch (e) {
    const failure = e instanceof MicrosoftSignInError ? e.failure : null
    // Microsoft unreachable, or refusing this server's own app (an expired client secret): an operator has to know.
    if (failure && failure !== 'unavailable' && failure !== 'config') return back(failure)
    captureError(e, { source: 'route', where: '/api/microsoft/callback', method: 'GET', tenantId: user.tenantId, requestId: requestIdOf(req) })
    return back(failure === 'config' ? 'config' : 'error')
  }
}
