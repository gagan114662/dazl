// The three request readings (hiring, a person newly in a role, a company event) as the guidance one model turn is given. Each rule is
// written once in its own plan file; this picks the ones the request asks for, so every search path reads the same sentences. A
// request that asks for none gets an empty string and its prompt is unchanged. `eventKind` says whether the rule must define
// event_kind, or the prompt already does.
import { companyEventDayPlan, companyEventPlan, requestAsksForCompanyEvent } from './company-event-plan.ts'
import { HIRING_CONTACT_RULE, HIRING_POSTING_FIELDS, hiringRolePlan, requestAsksForHiring } from './hiring-role-plan.ts'
import { newLeaderPlan, requestAsksForNewLeader } from './new-leader-plan.ts'

export function requestRules(query: string | null | undefined, reviewedSignals: readonly string[] | null | undefined, opts: { eventKind: boolean }): string {
  const rules: string[] = []
  if (requestAsksForHiring(query, reviewedSignals)) rules.push(hiringRolePlan(), HIRING_POSTING_FIELDS, HIRING_CONTACT_RULE)
  if (requestAsksForNewLeader(query, reviewedSignals)) rules.push(newLeaderPlan())
  if (requestAsksForCompanyEvent(query, reviewedSignals)) rules.push(opts.eventKind ? companyEventPlan() : companyEventDayPlan())
  return rules.join('\n')
}
