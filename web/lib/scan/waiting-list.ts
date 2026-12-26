// Who may start a search while dazl is in testing. Everyone else keeps their sign-in and saved leads and is told they are on a waiting list.
//   - On the operator's own plans (lib/llm/subscription-provider.ts): only the listed test accounts. A ChatGPT or Claude login is for its
//     owner's use, so customers never run on it.
//   - On API keys (DAZL_MODEL_ACCESS=api_key, lib/llm/model-access.ts): the people named in DAZL_EARLY_ACCESS_EMAILS, comma separated, once
//     they have confirmed that address. '*' opens dazl to everyone. Unset, nobody new is let in: switching to paid keys must not also open
//     the door to every account. The trial limits (lib/billing/trial-budget.ts) still hold for each of them.
import type { SessionUser } from '../auth-db.ts'
import type { Db } from '../db/client.ts'
import { chatgptTestUser, soleMember } from '../llm/chatgpt-test.ts'
import { apiKeyAccess } from '../llm/model-access.ts'
import { subscriptionLink } from '../llm/subscription-provider.ts'
export { WAITING_LIST_COPY } from './waiting-list-copy.ts'

export async function onWaitingList(db: Db, { actorId, tenantId }: Pick<SessionUser, 'actorId' | 'tenantId'>, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  if (subscriptionLink(env) !== null) return !(actorId === tenantId && chatgptTestUser(actorId, env) && await soleMember(db, tenantId))
  if (!limitedToEarlyAccounts(env)) return false
  const actor = await db.get<{ email: string }>('SELECT email FROM users WHERE id = ? AND email_verified_at IS NOT NULL', [actorId])
  return !actor || !invited(env).includes(actor.email.trim().toLowerCase())
}

/** A saved play's scheduled run has nobody signed in, so the account's founder is asked for. A run on the account's own key costs the
 *  operator nothing and goes on; on the operator's plans every search is the operator's, own key or not (scanModelProviders in
 *  lib/llm/subscription-provider.ts). The caller leaves the play due, so it runs once the founder is let in. */
export async function scheduledRunWaits(db: Db, tenantId: string, ownKey: boolean, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  return (!ownKey || subscriptionLink(env) !== null) && await onWaitingList(db, { actorId: tenantId, tenantId }, env)
}

const invited = (env: Record<string, string | undefined>): string[] => (env.DAZL_EARLY_ACCESS_EMAILS ?? '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean)

/** New accounts go on the waiting list: what the sign-up page says. */
export const limitedToEarlyAccounts = (env: Record<string, string | undefined> = process.env): boolean =>
  subscriptionLink(env) !== null || (apiKeyAccess(env) && !invited(env).includes('*'))
