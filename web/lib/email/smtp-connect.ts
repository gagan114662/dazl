import { isIP } from 'node:net'
import nodemailer from 'nodemailer'
import { defaultLookup, resolvePublic, type Lookup } from '../net/public-fetch.ts'
import { SignInRefused, type MailboxAuth } from './mailbox-auth.ts'

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

// Nodemailer dials the approved IP directly. TLS still checks the configured DNS name.
export async function smtpEndpoint(rawHost: string, port: number, lookup: Lookup = defaultLookup) {
  if (port !== 465 && port !== 587) throw new Error('Use SMTP TLS port 465 or 587')
  const hostname = rawHost.trim().toLowerCase()
  const labels = hostname.split('.')
  if (hostname.length > 253 || isIP(hostname) || labels.length < 2 || !labels.every(label => DNS_LABEL.test(label))) {
    throw new Error('Enter an SMTP hostname')
  }
  const addresses = await resolvePublic(hostname, lookup)
  if (!addresses) throw new Error('SMTP hostname must resolve to public addresses')

  return {
    host: addresses[0].address,
    port,
    secure: port === 465,
    requireTLS: port === 587,
    tls: { servername: hostname, rejectUnauthorized: true },
  }
}

type SmtpMailbox = { host: string; port: number; username: string } & MailboxAuth
export type SmtpOptions = Awaited<ReturnType<typeof smtpEndpoint>> & {
  auth: { user: string; pass: string } | { type: 'OAuth2'; user: string; accessToken: string }
  connectionTimeout: number
  greetingTimeout: number
  socketTimeout: number
}
type VerificationTransport = { verify(): Promise<boolean>; close(): void }
// refused: the server answered and refused the sign-in (nodemailer's EAUTH), as opposed to a name that did not resolve,
// a connection that failed or a server that stopped answering. It carries nothing the server said.
export class SmtpVerifyError extends Error {
  readonly refused: boolean
  constructor(refused: boolean) { super('Could not verify the SMTP mailbox'); this.refused = refused }
}

async function smtpOptions(input: SmtpMailbox, lookup?: Lookup): Promise<SmtpOptions> {
  if (!input.username.trim() || ('password' in input && !input.password)) throw new Error('Enter your SMTP username and app password')
  const endpoint = await smtpEndpoint(input.host, input.port, lookup)
  return {
    ...endpoint,
    // nodemailer signs in with SASL XOAUTH2 when given an access token and nothing to renew it with
    auth: 'password' in input ? { user: input.username, pass: input.password } : { type: 'OAuth2', user: input.username, accessToken: await input.accessToken() },
    connectionTimeout: 8_000,
    greetingTimeout: 8_000,
    socketTimeout: 12_000,
  }
}

export async function verifySmtpMailbox(input: SmtpMailbox, deps: {
  lookup?: Lookup
  connect?: (options: SmtpOptions) => VerificationTransport
} = {}): Promise<void> {
  const options = await smtpOptions(input, deps.lookup)
  let transport: VerificationTransport | undefined
  let refused = true
  try {
    transport = (deps.connect ?? (configuration => nodemailer.createTransport(configuration)))(options)
    if (await transport.verify()) return
  } catch (error) {
    // Server and transport errors may echo authentication data: only the error's code is read.
    refused = (error as { code?: unknown } | null)?.code === 'EAUTH'
  } finally {
    transport?.close()
  }
  throw new SmtpVerifyError(refused)
}

// Why a send was not confirmed. 'unreachable': the saved host no longer resolves to public addresses, so no connection
// was opened. 'sign_in': the relay refused the saved sign-in, nothing left. 'not_sent': the relay refused the sender or
// the recipient before taking the message, nothing left. 'unknown': the message may have been accepted (the connection
// failed during or after the transfer); it must not be resent blindly.
export type SmtpOutcome = 'unreachable' | 'sign_in' | 'not_sent' | 'unknown'
export class SmtpDeliveryError extends Error {
  readonly outcome: SmtpOutcome
  constructor(outcome: SmtpOutcome) {
    super(outcome === 'unknown' ? 'SMTP delivery could not be confirmed' : outcome === 'sign_in' ? 'The SMTP relay refused the sign-in'
      : outcome === 'unreachable' ? 'The SMTP host could not be reached' : 'The SMTP relay refused the message before it was sent')
    this.outcome = outcome
  }
}

// Nodemailer names the kind of failure (error.code). Only a refusal that provably came before the message was handed over
// is known not sent: the sign-in (EAUTH) or the envelope (EENVELOPE, sender or recipient refused) was refused. A socket
// error, timeout or closed connection can happen during or after the transfer, so it, and any unrecognised error, is 'unknown'.
function smtpOutcome(error: unknown): SmtpOutcome {
  const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  if (code === 'EAUTH') return 'sign_in'
  if (code === 'EENVELOPE') return 'not_sent'
  return 'unknown'
}

export type SmtpMessage = { envelope: { from: string; to: string }; raw: Buffer }
export type SendingTransport = {
  sendMail(message: SmtpMessage): Promise<{ accepted: string[]; messageId: string }>
  close(): void
}

export async function sendSmtpMessage(input: SmtpMailbox, message: SmtpMessage, deps: {
  lookup?: Lookup
  connect?: (options: SmtpOptions) => SendingTransport
  assertAuthorized: () => void
}): Promise<{ id: string }> {
  let options: SmtpOptions
  try {
    options = await smtpOptions(input, deps.lookup)
  } catch (error) {
    // No connection was opened: the saved host no longer resolves to public addresses, Microsoft could not be reached
    // for a token, or Microsoft refused the stored sign-in (a sign-in failure, as a refused app password is).
    throw new SmtpDeliveryError(error instanceof SignInRefused ? 'sign_in' : 'unreachable')
  }
  deps.assertAuthorized()
  let transport: SendingTransport | undefined
  let outcome: SmtpOutcome = 'unknown'
  try {
    transport = (deps.connect ?? (configuration => nodemailer.createTransport(configuration)))(options)
    const result = await transport.sendMail(message)
    if (result.accepted.length === 1 && result.accepted[0].toLowerCase() === message.envelope.to.toLowerCase()
      && result.messageId.trim()) return { id: result.messageId }
  } catch (error) {
    // The relay may have accepted the message before the connection failed. The error itself is never surfaced:
    // server replies can echo authentication data.
    outcome = smtpOutcome(error)
  } finally {
    transport?.close()
  }
  throw new SmtpDeliveryError(outcome)
}
