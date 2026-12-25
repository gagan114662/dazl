// Who may start a search while dazl is in testing. Everyone else keeps their sign-in and saved leads and is told they are on a waiting list.
//   - On the operator's own plans (lib/llm/subscription-provider.ts): only the listed test accounts. A ChatGPT or Claude login is for its
//     owner's use, so customers never run on it.
//   - On API keys (DAZL_MODEL_ACCESS=api_key, lib/llm/model-access.ts): the people named in DAZL_EARLY_ACCESS_EMAILS, comma separated, once
//     they have confirmed that address. '*' opens dazl to everyone. Unset, nobody new is let in: switching to paid keys must not also open
//     the door to every account. The trial limits (lib/billing/trial-budget.ts) still hold for each of them.
import type { Db } from '../db/client.ts'
import { chatgptTestUser, soleMember } from '../llm/chatgpt-test.ts'
import { apiKeyAccess } from '../llm/model-access.ts'
import { subscriptionLink } from '../llm/subscription-provider.ts'
export { WAITING_LIST_COPY } from './waiting-list-copy.ts'

export async function onWaitingList(db: Db, userId: string, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  if (subscriptionLink(env) !== null) return !(chatgptTestUser(userId, env) && await soleMember(db, userId))
  if (!limitedToEarlyAccounts(env)) return false
  // a personal workspace has its founder's id, so a workspace is let in by its founder's address
  const founder = await db.get<{ email: string }>('SELECT email FROM users WHERE id = ? AND email_verified_at IS NOT NULL', [userId])
  return !founder || !invited(env).includes(founder.email.trim().toLowerCase())
}

const invited = (env: Record<string, string | undefined>): string[] => (env.DAZL_EARLY_ACCESS_EMAILS ?? '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean)

/** New accounts go on the waiting list: what the sign-up page says. */
export const limitedToEarlyAccounts = (env: Record<string, string | undefined> = process.env): boolean =>
  subscriptionLink(env) !== null || (apiKeyAccess(env) && !invited(env).includes('*'))
