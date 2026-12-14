// The operator's own test route (Dec 2026): the searches and website reads of the accounts named in DAZL_CHATGPT_TEST_USERS
// make their model calls through the subscription link's Codex transport (ops/hermes_buyer_gateway.py), signed in with the
// operator's own ChatGPT plan. It is for the operator's personal testing only: a ChatGPT login is for its owner's own use
// (OpenAI's Terms of Use), so '*' or a long list turns the route off for everyone, and no other account ever takes it.
// Customers' searches need access made for apps (an API key) before launch.
import { AsyncLocalStorage } from 'node:async_hooks'

export const CODEX_TRANSPORT = 'codex'
// The model name the link reports for a Codex answer (ops/hermes_buyer_gateway.py codex_complete). It is free only inside
// the route: anywhere else it is a model dazl has no price for.
export const CODEX_MODEL = 'chatgpt-codex'
const MAX_TEST_ACCOUNTS = 3
const route = new AsyncLocalStorage<boolean>()

export function chatgptTestUser(userId: string | null | undefined, env: Record<string, string | undefined> = process.env): boolean {
  if (!userId) return false
  const ids = (env.DAZL_CHATGPT_TEST_USERS ?? '').split(',').map(id => id.trim()).filter(Boolean)
  if (ids.length > MAX_TEST_ACCOUNTS || ids.some(id => id.includes('*'))) return false
  return ids.includes(userId)
}

// Runs fn with the route on when userId is a test account; for every other account fn runs exactly as before.
export function withChatgptTest<T>(userId: string | null | undefined, fn: () => T): T {
  return chatgptTestUser(userId) ? route.run(true, fn) : fn()
}

export const onChatgptTest = (): boolean => route.getStore() === true
