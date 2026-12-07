import { connection } from 'next/server'
import { getDb } from '@/lib/db/client'
import { deepHealthResponse, makeDeepHealth } from '@/lib/ops/health-deep'

// Deep health (lib/ops/health-deep.ts): can this deployment run a scan? The store accepts a write, no scan is stuck in
// 'running' past the reaper's limit, and a model-provider credential is present (presence only: the provider is not
// called). 200 when all hold, else 503 naming the failing checks. Answered from a 15 s cache. Check names, fixed reason
// words and counts only. Separate from /api/health, which the deploy reads and which is unchanged.
const check = makeDeepHealth({ db: getDb, env: () => process.env })

export async function GET() {
  await connection()
  return deepHealthResponse(check)
}
