import { type NextRequest, NextResponse } from 'next/server'
import { getScanDb, requireUser } from '@/lib/scan/service'
import { getCrmConfig } from '@/lib/crm/index'
import { readHubSpotInventory } from '@/lib/crm/hubspot-inventory'
import { rateLimit } from '@/lib/rate-limit'
import { denied } from '@/lib/workspace-access'

const headers = { 'cache-control': 'no-store' }
const fail = (error: string, status: number) => NextResponse.json({ error }, { status, headers })

export async function GET(req: NextRequest) {
  const user = await requireUser()
  if (!user) return fail('Sign in again to read the HubSpot counts.', 401)
  const no = denied(user, 'configure')
  if (no) return no
  let cfg: ReturnType<typeof getCrmConfig>
  try { cfg = getCrmConfig(getScanDb(), user.tenantId) }
  catch { return fail('The saved CRM connection could not be read.', 503) }
  if (cfg?.provider !== 'hubspot' || !cfg.key) return fail('Connect HubSpot before checking counts.', 409)
  if (!(await rateLimit(`crm-inventory:${user.tenantId}`, 2, 60_000)).ok) return fail('Wait a minute before checking the counts again.', 429)
  return NextResponse.json(await readHubSpotInventory(cfg.key, fetch, req.signal), { headers })
}
