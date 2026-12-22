// While searches run on the operator's own plans (lib/llm/subscription-provider.ts), only the listed test accounts may start one:
// a ChatGPT or Claude login is for its owner's use. Every other account keeps its sign-in and saved leads and is told it is on a
// waiting list. Switching to API keys (DAZL_MODEL_ACCESS=api_key, lib/llm/model-access.ts) removes the list.
import type { Db } from '../db/client.ts'
import { chatgptTestUser, soleMember } from '../llm/chatgpt-test.ts'
import { subscriptionLink } from '../llm/subscription-provider.ts'
export { WAITING_LIST_COPY } from './waiting-list-copy.ts'

export async function onWaitingList(db: Db, userId: string, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  if (subscriptionLink(env) === null) return false
  return !(chatgptTestUser(userId, env) && await soleMember(db, userId))
}
