import { NextRequest, NextResponse } from 'next/server'
import { requireUser } from '@/lib/scan/service'
import { getDb } from '@/lib/db/client'
import { MicrosoftSignInError, startMicrosoftSignIn } from '@/lib/email/microsoft-sign-in'
import { denied, stale } from '@/lib/workspace-access'

// Starts Microsoft sign-in for the workspace's own mailbox (Refs #2402). A browser navigation, like the Gmail connect.
export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return NextResponse.redirect(new URL('/sign-in', process.env.PUBLIC_BASE_URL || req.url))
  const no = denied(user, 'configure'); if (no) return no
  // a stale session goes back to Settings, which asks to confirm it is them
  if (stale(user)) return NextResponse.redirect(new URL('/app/settings?reauth=1#gmail', process.env.PUBLIC_BASE_URL || req.url))
  try {
    return NextResponse.redirect(await startMicrosoftSignIn(await getDb(), user.tenantId))
  } catch (e) {
    if (e instanceof MicrosoftSignInError && e.failure === 'config') return NextResponse.json({ error: 'Microsoft sign-in is not set up on this server yet' }, { status: 503 })
    throw e
  }
}
