import {migratePlayResearch} from './play-research-schema.ts'
// Every sqlite migrate*() the app runs, in one place: the schema extractor (scripts/pg-migrate/extract-schema.ts) and the
// two-engine test harness (test/helpers/engines.ts) both use it, so the PG schema and the test schema cannot drift.
import type Database from 'better-sqlite3'
import { migrateLiTasks } from '../linkedin-tasks/store.ts'
import { migrateInsertionOrder } from './insertion-order.ts'
import { migrateAuth } from './sqlite-store.ts'
import { migratePlatform } from './platform-tables.ts'
import { migrateScan } from '../scan/store.ts'
import { migrateCompanyDeals } from '../scan/company-deal.ts'
import { migrateCompanyRenewals } from '../scan/company-renewal.ts'
import { migrateWorkspaceGoals } from './workspace-goal.ts'
import { migrateSourceRuns } from '../scan/source-runs.ts'
import { migrateCsv } from '../scan/csv-import.ts'
import { migrateCommenterImport } from '../scan/commenter-import.ts'
import { migrateTrial } from '../scan/trial.ts'
import { migrateOutreach } from '../outreach/store.ts'
import { migrateInboxClaims } from '../outreach/inbox-claim.ts'
import { migrateSequences } from '../outreach/sequences.ts'
import { migrateReplies } from '../outreach/replies.ts'
import { migrateBounceLedger } from '../outreach/bounce-ledger.ts'
import { migrateBounceScan } from '../outreach/bounce-scan.ts'
import { migrateLedger } from '../outreach/ledger.ts'
import { migrateReopen } from '../outreach/reopen.ts'
import { migrateAutopilot } from '../outreach/autopilot.ts'
import { migrateCalcom } from '../calcom/index.ts'
import { migrateIndexing } from '../seo/indexing.ts'
import { migrateBriefs } from '../seo/brief.ts'
import { migrateSeo } from '../seo/audit.ts'
import { migrateNewsjacks } from '../seo/newsjack.ts'
import { migrateMonitors } from '../monitors.ts'
import { migratePlans } from '../plans.ts'
import { migrateMemory } from '../memory.ts'
import { migrateFeedback } from '../scan/feedback.ts'
import { migrateKeys } from '../llm/key-store.ts'
import { migrateWatch } from '../watch.ts'
import { migrateWarm } from '../warm/connections.ts'
import { migrateConnectors } from '../connectors/store.ts'
import { migrateBilling } from '../billing/stripe.ts'
import { migrateOauth } from '../auth-google.ts'
import { migrateTinyfish } from '../search/tinyfish.ts'
import { migrateThreadReplies } from '../replies/threads.ts'
import { migrateEvents } from '../events/store.ts'
import { migrateAdvanced } from '../advanced/index.ts'
import { migrateCompetitors } from '../signals/competitor-reddit.ts'
import { migrateQualify } from '../scan/qualify-run.ts'
import { migrateModelUsage } from '../scan/model-usage.ts'
import { migrateSourceStats } from '../search/trace.ts'
import { migrateSourceReview } from '../scan/source-review.ts'
import { migrateHiringFeed } from '../scan/job-feed.ts'
import { migrateEmailGuess } from '../people/email-pattern.ts'
import { migratePublishedDisplay } from '../people/published-display.ts'
import { migrateWorkEmail } from '../people/work-email.ts'
import { SqliteQueue } from '../queue/sqlite.ts'
import { migrateTrialBudget } from '../billing/trial-budget.ts'
import { migrateSchedulerRuns } from '../ops/scheduler-runs.ts'
import { migrateWorkspaceStalls } from '../ops/workspace-stalls.ts'
import { migrateTenantLifecycle } from './tenant-guard.ts'
import { migratePreviewClaim } from '../scan/preview-claim.ts'
import { migrateTraceStore } from '../evals/trace-tables.ts'
import { migrateWorkers } from '../workers/store.ts'
import { migrateFirstParty } from '../signals/first-party.ts'
import { migrateNeedEvidence } from '../scan/need-evidence.ts'
import { migratePlanInterest } from '../plan-interest.ts'
import { migrateSmtpMailboxes } from '../email/smtp-store.ts'

import { sqliteTransaction } from './client.ts'
import { APOLLO_CREDIT_LEDGER_SCHEMA, APOLLO_CREDIT_TOTAL_SCHEMA } from '../enrich/apollo-credit-ledger.ts'

export function migrateAllSqlite(db: Database.Database): void {
  migrateAuth(db)
  migratePlatform(db)
  const migrates = [
    migrateScan, migrateCompanyDeals, migrateCompanyRenewals, migrateWorkspaceGoals, migrateSourceRuns, migrateCsv, migrateCommenterImport, migrateTrial,
    migrateOutreach, migrateInboxClaims, migrateSequences, migrateReplies, migrateBounceLedger, migrateBounceScan, migrateLedger, migrateReopen,
    migrateAutopilot, migrateCalcom, migrateIndexing, migrateBriefs, migrateSeo,
    migrateNewsjacks, migrateMonitors, migratePlans, migrateMemory, migrateFeedback, migrateKeys,
    migrateWatch, migrateWarm, migrateConnectors, migrateBilling, migrateOauth,
    migrateTinyfish, migrateThreadReplies, migrateEvents, migrateAdvanced, migrateCompetitors,
    migrateQualify, migrateModelUsage, migrateSourceStats, migrateSourceReview, migratePlayResearch, migrateHiringFeed, migrateEmailGuess, migrateWorkEmail, migratePublishedDisplay,
    migrateTrialBudget, migrateSchedulerRuns, migrateWorkspaceStalls, migratePreviewClaim, migrateTraceStore, migrateWorkers,
    migrateFirstParty, migrateNeedEvidence, migrateLiTasks, migratePlanInterest, migrateSmtpMailboxes,
  ]
  for (const m of migrates) m(db)
  // The queue adapter owns its tables and creates them in its constructor.
  new SqliteQueue(db)
  // Last: it adds a column to tables the migrations above create.
  migrateInsertionOrder(db)
  sqliteTransaction(db, function* (tx) {
    const total = yield* tx.get('PRAGMA table_info(apollo_credit_total)')
    if (!total) {
      // Older ledgers may have lost tenant receipts. An unknown total refuses all admission.
      const legacy = yield* tx.get('PRAGMA table_info(apollo_credit_ledger)')
      yield* tx.run(APOLLO_CREDIT_TOTAL_SCHEMA)
      if (legacy) yield* tx.run('INSERT INTO apollo_credit_total (singleton, used) VALUES (1, NULL)')
    }
    yield* tx.run(APOLLO_CREDIT_LEDGER_SCHEMA)
  })
  // After every table exists: the deleted-tenant guard is a trigger on each tenant-scoped table.
  migrateTenantLifecycle(db)
}
