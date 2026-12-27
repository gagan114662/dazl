import {migratePlayResearch} from '../db/play-research-schema.ts'
import { migrateSourceReview } from './source-review.ts'
import { migrateSchedulerRuns } from '../ops/scheduler-runs.ts'
import { migrateTenantLifecycle } from '../db/tenant-guard.ts'
import { migrateInsertionOrder } from '../db/insertion-order.ts'
import { migrateSequences } from '../outreach/sequences.ts'
import { cookies } from 'next/headers'
import { getSessionUser } from '../auth-db'
import { sqliteDb } from '../db/client.ts'
import { getAuthDb } from '../db/sqlite-store.ts'
import { migrateScan } from './store.ts'
import { migrateWatch } from '../watch.ts'
import { migrateKeys } from '../llm/key-store.ts'
import { migrateAdvanced } from '../advanced/index.ts'
import { migrateConnectors } from '../connectors/store.ts'
import { migratePlans } from '../plans.ts'
import { migrateBilling } from '../billing/stripe.ts'
import { migrateOutreach } from '../outreach/store.ts'
import { migrateAutopilot } from '../outreach/autopilot.ts'
import { migrateLedger } from '../outreach/ledger.ts'
import { migrateMonitors } from '../monitors.ts'
import { migrateCsv } from './csv-import.ts'
import { migrateCommenterImport } from './commenter-import.ts'
import { migrateMemory } from '../memory.ts'
import { migrateReopen } from '../outreach/reopen.ts'
import { migrateReplies } from '../outreach/replies.ts'
import { migrateBounceLedger } from '../outreach/bounce-ledger.ts'
import { migrateBounceScan } from '../outreach/bounce-scan.ts'
import { migrateThreadReplies } from '../replies/threads.ts'
import { migrateTrial } from './trial.ts'
import { migrateCompanyDeals } from './company-deal.ts'
import { migrateCompanyRenewals } from './company-renewal.ts'
import { migratePreviewClaim } from './preview-claim.ts'
import { migrateCompetitors } from '../signals/competitor-reddit.ts'
import { migrateNeedEvidence } from './need-evidence.ts'
import { migrateEvents } from '../events/store.ts'
import { migrateSeo } from '../seo/audit.ts'
import { migrateWarm } from '../warm/connections.ts'

let ready = false
export function getScanDb() {
  const db = getAuthDb()
  if (!ready) {
    migrateSchedulerRuns(db)
    migrateScan(db)
    migrateCompanyDeals(db)
    migrateCompanyRenewals(db)
    migratePreviewClaim(db)
    migrateSourceReview(db)
    migratePlayResearch(db)
    migrateWatch(db)
    migrateKeys(db)
    migratePlans(db)
    migrateConnectors(db)
    migrateAdvanced(db)
    migrateBilling(db)
    migrateOutreach(db)
    migrateAutopilot(db)
    migrateLedger(db)
    migrateReplies(db)
    migrateBounceLedger(db)
    migrateBounceScan(db)
    migrateThreadReplies(db)
    migrateSequences(db)
    migrateTrial(db)
    migrateCompetitors(db)
    migrateNeedEvidence(db)
    migrateEvents(db)
    migrateWarm(db)
    migrateSeo(db)
    migrateMonitors(db)
    migrateCsv(db)
    migrateCommenterImport(db)
    migrateMemory(db)
    migrateReopen(db)
    migrateInsertionOrder(db) // last: adds insert_seq to tables created above
    migrateTenantLifecycle(db) // after it: a deleted-tenant guard trigger on every tenant-scoped table that now exists
    ready = true
  }
  return db
}

export async function requireUser() {
  return await getSessionUser((await cookies()).get('dazl_session')?.value)
}

// POST /api/scan currently commits to this store even during the account
// store's Postgres transition. Keep new scan consumers on the Db interface.
export function interactiveScanDb() {
  return sqliteDb(getScanDb())
}
