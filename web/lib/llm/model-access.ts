// How dazl reaches a model. Setting DAZL_MODEL_ACCESS=api_key is the one switch from the operator's subscriptions (the plan link
// and its waiting list) to API keys; unset, the subscriptions are used. Customers' searches need API-key access before launch.
import { operatorKey, type OperatorKey } from '../scan/trial.ts'

export const apiKeyAccess = (env: Record<string, string | undefined> = process.env): boolean => env.DAZL_MODEL_ACCESS === 'api_key'

// The platform key for work whose account has no key of its own. Present only after the switch, so no plan-mode path ever reads it.
export function platformKey(env: Record<string, string | undefined> = process.env): OperatorKey | null {
  return apiKeyAccess(env) ? operatorKey(env) : null
}
