// While searches run on the operator's own plans (lib/llm/subscription-provider.ts), only the listed test accounts may start one:
// a ChatGPT or Claude login is for its owner's use. Every other account keeps its sign-in and saved leads and is told it is on a
// waiting list. Switching to API keys (DAZL_MODEL_ACCESS=api_key, lib/llm/model-access.ts) removes the list.
import { chatgptTestUser } from '../llm/chatgpt-test.ts'
import { subscriptionLink } from '../llm/subscription-provider.ts'
export { WAITING_LIST_COPY } from './waiting-list-copy.ts'

export function onWaitingList(userId: string, env: Record<string, string | undefined> = process.env): boolean {
  return subscriptionLink(env) !== null && !chatgptTestUser(userId, env)
}
