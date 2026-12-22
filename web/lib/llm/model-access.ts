// How dazl reaches a model. Setting DAZL_MODEL_ACCESS=api_key is the one switch from the operator's subscriptions (the plan link
// and its waiting list) to API keys; unset, the subscriptions are used. Customers' searches need API-key access before launch.
import { operatorKey, type OperatorKey } from '../scan/trial.ts'
import { subscriptionLink, subscriptionProvider } from './subscription-provider.ts'
import type { Provider } from './provider.ts'

export const apiKeyAccess = (env: Record<string, string | undefined> = process.env): boolean => env.DAZL_MODEL_ACCESS === 'api_key'

// The platform key for work whose account has no key of its own. Present only after the switch, so no plan-mode path ever reads it.
export function platformKey(env: Record<string, string | undefined> = process.env): OperatorKey | null {
  return apiKeyAccess(env) ? operatorKey(env) : null
}

// The providers a scan's model steps use. A search that runs on the subscription (Hermes search) holds no API key, so its
// other steps go through the link as well; the vendor's token counter (an API call that needs a key) is not used there.
// An injected provider set (tests, traces) and a deployment without the link are returned unchanged.
export function scanModelProviders<T extends Record<string, Provider>>(base: T, o: { injected: boolean; subscriptionSearch: boolean }, env: Record<string, string | undefined> = process.env): { providers: T; countTokens: boolean } {
  if (o.injected || !o.subscriptionSearch || !subscriptionLink(env)) return { providers: base, countTokens: true }
  return { providers: { ...base, anthropic: subscriptionProvider }, countTokens: false }
}

// Whose model a fit check uses: the subscription link when it is configured (the account's key is not even read), otherwise
// the account's own key as before. The apiKey of the link is a label for the "has access" check, never a credential.
export interface ModelAccess { vendor: 'anthropic' | 'openai' | null; provider: Provider | null; apiKey: string | null }
export function fitCheckAccess(own: () => ModelAccess, env: Record<string, string | undefined> = process.env): ModelAccess {
  return subscriptionLink(env) ? { vendor: 'anthropic', provider: subscriptionProvider, apiKey: 'subscription-link' } : own()
}
