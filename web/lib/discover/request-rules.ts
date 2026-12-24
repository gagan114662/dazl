// The three request readings (hiring, a person newly in a role, a company event) as the guidance one model turn is given. Each rule is
// written once in its own plan file; this picks the ones the request asks for, so every search path reads the same sentences. A
// request that asks for none gets an empty string and its prompt is unchanged. `eventKind` says whether the rule must define
// event_kind, or the prompt already does. A search whose planner read the request (request-reading.ts) passes that reading; without
// one the grammar reads the request and its reviewed signals.
import { companyEventDayPlan, companyEventPlan } from './company-event-plan.ts'
import { HIRING_CONTACT_RULE, HIRING_POSTING_FIELDS, hiringRolePlan } from './hiring-role-plan.ts'
import { newLeaderPlan } from './new-leader-plan.ts'
import { grammarReading, type RequestReading } from './request-reading.ts'

export function requestRules(query: string | null | undefined, reviewedSignals: readonly string[] | null | undefined, opts: { eventKind: boolean }, reading?: RequestReading): string {
  const read = reading ?? grammarReading(query, reviewedSignals)
  const rules: string[] = []
  if (read.hiring) rules.push(hiringRolePlan(), HIRING_POSTING_FIELDS, HIRING_CONTACT_RULE)
  if (read.new_leader) rules.push(newLeaderPlan())
  if (read.company_event) rules.push(opts.eventKind ? companyEventPlan() : companyEventDayPlan())
  return rules.join('\n')
}
