// Microsoft sign-in for an Outlook.com or Microsoft 365 mailbox (Refs #2402). Microsoft takes no app password for reading
// mail and is switching password sign-in off for sending, so the mailbox is connected with Microsoft's own sign-in
// (OAuth 2.0 authorization code flow with PKCE, the "common" endpoint, which serves work and personal accounts alike).
//
// The connected mailbox is the workspace's own mailbox, exactly as one connected with an app password: it sends over SMTP
// and is read over IMAP by the same code (lib/outreach/mailbox.ts, lib/email/imap-monitor.ts), under the same read consent
// and the same reply, opt-out and bounce rules. Only the sign-in differs: SASL XOAUTH2 with a short-lived access token in
// place of the password. The access token is fetched for each use from the stored refresh token and never kept.
//
// What is asked of Microsoft: sending as the person (SMTP.Send) and reading their mailbox over IMAP
// (IMAP.AccessAsUser.All), plus the sign-in scopes that return a refresh token and the address. dazl reads nothing until
// the workspace turns reply reading on, as for any mailbox.
//
// Server set-up: a Microsoft Entra app registration ("Accounts in any organizational directory and personal Microsoft
// accounts") with the redirect URI <PUBLIC_BASE_URL>/api/microsoft/callback and the two delegated permissions above,
// whose id and secret are MICROSOFT_CLIENT_ID and MICROSOFT_CLIENT_SECRET. Without both, the connect route answers that
// Microsoft sign-in is not set up and Settings does not offer it.
import { createHash, randomBytes } from 'node:crypto'
import { asDb, type DbLike } from '../db/client.ts'
import { EMAIL_RE } from '../gmail/mime.ts'
import { decryptSecret, encryptSecret } from '../secrets.ts'
import { SmtpVerifyError, verifySmtpMailbox, type SmtpOptions } from './smtp-connect.ts'
import { verifyImapMailbox, type ImapDeps } from './imap-client.ts'
import { microsoftCredentialContext, saveMicrosoftMailbox } from './smtp-store.ts'
import { SignInRefused } from './mailbox-auth.ts'
import type { Lookup } from '../net/public-fetch.ts'

export const MICROSOFT_SMTP_SCOPE = 'https://outlook.office.com/SMTP.Send'
export const MICROSOFT_IMAP_SCOPE = 'https://outlook.office.com/IMAP.AccessAsUser.All'
export const MICROSOFT_SCOPES = ['openid', 'email', 'offline_access', MICROSOFT_SMTP_SCOPE, MICROSOFT_IMAP_SCOPE]
const AUTHORITY = 'https://login.microsoftonline.com/common/oauth2/v2.0'
// The directory every personal Microsoft account (Outlook.com, Hotmail, Live) signs in from.
const PERSONAL_ACCOUNTS = '9188040d-6c67-4c5b-b112-36a304b66dad'
// Microsoft's servers for OAuth sign-in. Personal accounts send through smtp-mail.outlook.com; both read from
// outlook.office365.com (learn.microsoft.com/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth,
// support.microsoft.com/office/pop-imap-and-smtp-settings-for-outlook-com).
export const MICROSOFT_IMAP = { host: 'outlook.office365.com', port: 993 }
const SMTP_WORK = { host: 'smtp.office365.com', port: 587 }
const SMTP_PERSONAL = { host: 'smtp-mail.outlook.com', port: 587 }
const STATE_TTL_S = 600
// The sign-in states share the Gmail connect's table. Hashed under their own prefix, a Microsoft state never answers a
// Gmail callback, and a Gmail state never answers this one.
const stateKey = (state: string) => createHash('sha256').update(`microsoft:${state}`).digest('hex')

export interface MicrosoftEnv { MICROSOFT_CLIENT_ID?: string; MICROSOFT_CLIENT_SECRET?: string; PUBLIC_BASE_URL?: string }
export interface MicrosoftDeps {
  env?: MicrosoftEnv
  fetchImpl?: typeof fetch
  master?: Buffer
  now?: number
  // the sign-in checks made before the mailbox is saved: name lookups and the two server connections
  lookup?: Lookup
  smtpConnect?: (options: SmtpOptions) => { verify(): Promise<boolean>; close(): void }
  imap?: ImapDeps
}

// config: the server has no Microsoft app, or Microsoft refused the app itself (a wrong or expired client secret).
// state: the return does not match a sign-in this workspace started. refused: Microsoft refused the code or the refresh
// token, or did not grant sending. no_address: the account has no email address. smtp_refused: Microsoft's outgoing
// server refused the token (on Microsoft 365 an administrator can turn authenticated SMTP off for a mailbox).
// unavailable: Microsoft could not be reached or answered with an error of its own.
export type MicrosoftFailure = 'config' | 'state' | 'refused' | 'no_address' | 'smtp_refused' | 'unavailable'
export class MicrosoftSignInError extends Error {
  readonly failure: MicrosoftFailure
  constructor(failure: MicrosoftFailure) { super(`microsoft sign-in: ${failure}`); this.failure = failure }
}

export const microsoftConfigured = (env: MicrosoftEnv = process.env as MicrosoftEnv): boolean =>
  !!env.MICROSOFT_CLIENT_ID?.trim() && !!env.MICROSOFT_CLIENT_SECRET?.trim()

export function microsoftRedirectUri(env: MicrosoftEnv): string {
  return `${(env.PUBLIC_BASE_URL || 'https://dazl.ai').replace(/\/$/, '')}/api/microsoft/callback`
}

function client(env: MicrosoftEnv) {
  if (!microsoftConfigured(env)) throw new MicrosoftSignInError('config')
  return { id: env.MICROSOFT_CLIENT_ID!.trim(), secret: env.MICROSOFT_CLIENT_SECRET!.trim() }
}

const nowS = (d: MicrosoftDeps) => d.now ?? Math.floor(Date.now() / 1000)

// The address Microsoft sends to the sign-in page, with a one-time state bound to the workspace and a PKCE verifier.
// prompt=select_account: a person signed in to several Microsoft accounts picks the mailbox instead of getting the last one.
export async function startMicrosoftSignIn(db: DbLike, tenantId: string, deps: MicrosoftDeps = {}): Promise<string> {
  const env = deps.env ?? (process.env as MicrosoftEnv)
  const c = client(env)
  const state = randomBytes(24).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const t = nowS(deps)
  const store = asDb(db)
  await store.run('DELETE FROM oauth_states WHERE expires_at < ?', [t])
  await store.run('INSERT INTO oauth_states (state_hash, tenant_id, verifier, expires_at) VALUES (?, ?, ?, ?)', [stateKey(state), tenantId, verifier, t + STATE_TTL_S])
  const q = new URLSearchParams({
    client_id: c.id,
    response_type: 'code',
    redirect_uri: microsoftRedirectUri(env),
    response_mode: 'query',
    scope: MICROSOFT_SCOPES.join(' '),
    state,
    prompt: 'select_account',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  })
  return `${AUTHORITY}/authorize?${q}`
}

type TokenAnswer = { access_token?: string; refresh_token?: string; id_token?: string; scope?: string; error?: string }

// The token endpoint's error codes that mean the person's grant is gone (expired, revoked, consent withdrawn, account
// disabled), so only signing in again helps. The app's own refusals mean the server's Microsoft app is wrong, which no
// sign-in fixes (learn.microsoft.com/entra/identity-platform/v2-oauth2-auth-code-flow#error-codes-for-token-endpoint-errors).
const GRANT_REFUSED = new Set(['invalid_grant', 'interaction_required', 'consent_required'])
const APP_REFUSED = new Set(['invalid_client', 'unauthorized_client'])

// One call to Microsoft's token endpoint. Microsoft's own words (error_description) are never kept or logged.
async function token(env: MicrosoftEnv, form: Record<string, string>, deps: MicrosoftDeps): Promise<TokenAnswer> {
  const c = client(env)
  let res: Response
  try {
    res = await (deps.fetchImpl ?? fetch)(`${AUTHORITY}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...form }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    throw new MicrosoftSignInError('unavailable')
  }
  const answer = await res.json().catch(() => null) as TokenAnswer | null
  if (!res.ok) {
    const code = typeof answer?.error === 'string' ? answer.error : ''
    throw new MicrosoftSignInError(GRANT_REFUSED.has(code) ? 'refused' : APP_REFUSED.has(code) ? 'config' : 'unavailable')
  }
  if (!answer?.access_token) throw new MicrosoftSignInError('unavailable')
  return answer
}

// Microsoft lists granted scopes with or without the resource in front (SMTP.Send, https://outlook.office.com/SMTP.Send).
const granted = (scope: string | undefined, wanted: string) => {
  const name = wanted.slice(wanted.lastIndexOf('/') + 1).toLowerCase()
  return (scope ?? '').split(/\s+/).some(s => s.toLowerCase() === wanted.toLowerCase() || s.toLowerCase() === name)
}

// The mailbox address and whether it is a personal account, from the ID token Microsoft's token endpoint returned over
// TLS (so its signature is not checked again). `email` is the mailbox's address when Microsoft gives it; otherwise the
// sign-in name, when it is an address. Either is proved before anything is saved: dazl signs in to the mailbox's
// outgoing server as that address with the new token.
function idTokenAccount(idToken: string | undefined): { email: string; personal: boolean } | null {
  if (!idToken) return null
  try {
    const p = JSON.parse(Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')) as { email?: unknown; preferred_username?: unknown; tid?: unknown }
    const email = [p.email, p.preferred_username].find((v): v is string => typeof v === 'string' && EMAIL_RE.test(v.trim()))
    return email ? { email: email.trim().toLowerCase(), personal: p.tid === PERSONAL_ACCOUNTS } : null
  } catch {
    return null
  }
}

export interface MicrosoftConnected { id: string; email: string; reading: boolean }

// The return from Microsoft's sign-in page. The state is used once, even on failure. Nothing is saved unless Microsoft
// granted sending and dazl could sign in to the mailbox's outgoing server with the new token, as the address it names.
// The incoming server is checked the same way: when it refuses (IMAP turned off for the mailbox, or the permission not
// granted), the mailbox is saved for sending only, as an app-password mailbox saved without an incoming server is.
export async function completeMicrosoftSignIn(db: DbLike, tenantId: string, code: string, state: string, deps: MicrosoftDeps = {}): Promise<MicrosoftConnected> {
  const env = deps.env ?? (process.env as MicrosoftEnv)
  client(env)
  const store = asDb(db)
  const key = stateKey(state)
  // Only the return whose delete removed the state may redeem it: on Postgres two returns can both read it first.
  const row = await store.tx(function* (t) {
    const r = yield* t.get<{ tenant_id: string; verifier: string; expires_at: number | string }>('SELECT tenant_id, verifier, expires_at FROM oauth_states WHERE state_hash = ?', [key])
    return (yield* t.run('DELETE FROM oauth_states WHERE state_hash = ?', [key])).changes === 1 ? r : undefined
  })
  if (!row || row.tenant_id !== tenantId || Number(row.expires_at) < nowS(deps)) throw new MicrosoftSignInError('state')

  const t = await token(env, { grant_type: 'authorization_code', code, redirect_uri: microsoftRedirectUri(env), code_verifier: row.verifier, scope: MICROSOFT_SCOPES.join(' ') }, deps)
  if (!t.refresh_token || !granted(t.scope, MICROSOFT_SMTP_SCOPE)) throw new MicrosoftSignInError('refused')
  const account = idTokenAccount(t.id_token)
  if (!account) throw new MicrosoftSignInError('no_address')
  const accessToken = async () => t.access_token!
  const smtp = account.personal ? SMTP_PERSONAL : SMTP_WORK
  try {
    await verifySmtpMailbox({ ...smtp, username: account.email, accessToken }, { lookup: deps.lookup, connect: deps.smtpConnect })
  } catch (e) {
    throw new MicrosoftSignInError(e instanceof SmtpVerifyError && e.refused ? 'smtp_refused' : 'unavailable')
  }
  let reading = false
  if (granted(t.scope, MICROSOFT_IMAP_SCOPE)) {
    try {
      await verifyImapMailbox({ ...MICROSOFT_IMAP, username: account.email, accessToken }, { lookup: deps.lookup, ...deps.imap })
      reading = true
    } catch { /* saved for sending only; Settings says replies are not read */ }
  }
  const id = await saveMicrosoftMailbox(store, tenantId, { email: account.email, smtp, imap: reading ? MICROSOFT_IMAP : null, refreshToken: t.refresh_token }, deps.master)
  return { id, email: account.email, reading }
}

// A fresh access token for one send or one read of exactly this connection. Microsoft answers a refresh with a new
// refresh token, and the one kept expires if it is never replaced, so the new one is stored, only on this connection and
// only over the one this call read: two uses that refresh at once both get a working token, and the first to finish
// keeps its refresh token. A connection replaced meanwhile is left as it is; the caller's own check refuses the use.
// SignInRefused: Microsoft refused the refresh token, or this connection is no longer the workspace's Microsoft mailbox.
export async function microsoftAccessToken(db: DbLike, tenantId: string, connectionId: string, deps: MicrosoftDeps = {}): Promise<string> {
  const env = deps.env ?? (process.env as MicrosoftEnv)
  const store = asDb(db)
  const row = await store.get<{ sealed: string | null }>("SELECT smtp_password_encrypted AS sealed FROM mailbox_connections WHERE tenant_id = ? AND provider = 'outlook' AND id = ?", [tenantId, connectionId])
  if (!row?.sealed) throw new SignInRefused()
  const context = microsoftCredentialContext(tenantId, connectionId)
  const refresh = decryptSecret(row.sealed, context, deps.master)
  let t: TokenAnswer
  try {
    t = await token(env, { grant_type: 'refresh_token', refresh_token: refresh, scope: MICROSOFT_SCOPES.join(' ') }, deps)
  } catch (e) {
    throw e instanceof MicrosoftSignInError && e.failure === 'refused' ? new SignInRefused() : e
  }
  if (t.refresh_token && t.refresh_token !== refresh) {
    await store.run("UPDATE mailbox_connections SET smtp_password_encrypted = ? WHERE tenant_id = ? AND provider = 'outlook' AND id = ? AND smtp_password_encrypted = ?",
      [encryptSecret(t.refresh_token, context, deps.master), tenantId, connectionId, row.sealed])
  }
  return t.access_token!
}
