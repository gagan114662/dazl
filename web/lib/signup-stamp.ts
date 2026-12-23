// #2259: dazl mails a sign-up confirmation only for a sign-up sent from its own sign-up page. In December a script
// posted hundreds of sign-ups straight to the route without loading the page, for addresses whose owners had not asked,
// and each got a confirmation email; Gmail then began filing dazl's account mail in Spam. The page renders this stamp in
// a hidden field and the route checks it before it creates an account or sends any mail. A stamp is not single-use: it
// stops a script that only posts to the route, not one that loads the page first.
import { createHmac, timingSafeEqual } from 'node:crypto'
import { getMasterKey } from './secrets.ts'

export const SIGNUP_STAMP_FIELD = 'form_stamp'
// A sign-up page left open longer than this asks to be reloaded (lib/signup-form-fallback.ts, code 'stale').
export const SIGNUP_STAMP_TTL_S = 24 * 60 * 60
// The page and the route may run on different instances; a clock this far ahead of the route's still counts.
const CLOCK_SKEW_S = 60

const stampKey = (env: NodeJS.ProcessEnv) => createHmac('sha256', getMasterKey(env)).update('dazl-signup-stamp-v1').digest()
const mac = (key: Buffer, issued: number) => createHmac('sha256', key).update(String(issued)).digest('base64url').slice(0, 32)

// '' when DAZL_MASTER_KEY is missing or malformed (readiness already fails then, lib/ops/health.ts): the page still
// renders, and the route refuses the empty stamp, so nothing is mailed without the key.
export function signUpStamp(nowS: number = Math.floor(Date.now() / 1000), env: NodeJS.ProcessEnv = process.env): string {
  let key: Buffer
  try { key = stampKey(env) } catch { return '' }
  const issued = Math.floor(nowS)
  return `${issued}.${mac(key, issued)}`
}

export function signUpStampValid(value: unknown, nowS: number = Math.floor(Date.now() / 1000), env: NodeJS.ProcessEnv = process.env): boolean {
  if (typeof value !== 'string') return false
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]{32})$/.exec(value)
  if (!m) return false
  const issued = Number(m[1])
  if (issued > nowS + CLOCK_SKEW_S || nowS - issued > SIGNUP_STAMP_TTL_S) return false
  let key: Buffer
  try { key = stampKey(env) } catch { return false }
  return timingSafeEqual(Buffer.from(m[2]), Buffer.from(mac(key, issued)))
}
