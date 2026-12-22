import type { Tx, TxBody } from '../db/client.ts'
import { writeSellerDecisionsStep, type SellerDecision } from './intelligence.ts'
import { bindOperationKey } from './operation-key.ts'
import type { QueryInput, ScanInput } from './store.ts'
import { jobStep, queryJobStep } from './store-db.ts'
import { recordTrialScanStep } from './trial.ts'
import { recordQueuedWebsiteApprovalStep, type verifyWebsiteApproval } from './website-profile-provenance.ts'

type JobInput = { query: QueryInput } | { business: ScanInput; runBudget: string | null }
type Admission = {
  id: string
  tenantId: string
  input: JobInput
  runOn: string | null
  estimate: string | null
  funding: { kind: 'user' } | { kind: 'trial'; ip: string }
  operation: { key: string; hash: string } | null
  websiteApproval: ReturnType<typeof verifyWebsiteApproval>
  decisions: SellerDecision[]
}

export class WebsiteApprovalStale extends Error {}

// The admission fence encloses this entire write. A claimer must not see the job without its funding, estimate or review.
export function* writeAdmittedScan(t: Tx, a: Admission, now: number): TxBody<void> {
  if ('query' in a.input) yield* queryJobStep(t, a.tenantId, { ...a.input.query, id: a.id }, now)
  else yield* jobStep(t, a.tenantId, { ...a.input.business, id: a.id }, a.input.runBudget, now)
  yield* t.run('UPDATE scan_jobs SET search_accepted_at = created_at, run_on = ?, estimate = ?, funded_by = ? WHERE user_id = ? AND id = ?',
    [a.runOn, a.estimate, a.funding.kind, a.tenantId, a.id])
  if (a.operation) yield* bindOperationKey(t, a.tenantId, a.id, a.operation.key, a.operation.hash, now)
  if (a.websiteApproval && !(yield* recordQueuedWebsiteApprovalStep(t, a.websiteApproval, a.id))) throw new WebsiteApprovalStale()
  yield* writeSellerDecisionsStep(t, a.decisions)
  if (a.funding.kind === 'trial') yield* recordTrialScanStep(t, a.tenantId, a.id, a.funding.ip, now)
}
