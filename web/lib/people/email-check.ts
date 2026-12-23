// #1391: what a free check of a PUBLISHED work email may say, as three states and no more.
//   mx_found          - the address's domain has a mail server (a DNS MX record). Nothing about the mailbox itself.
//   mailbox_accepted  - a recorded check in which the mail server accepted this exact mailbox (contact-route.ts 'accepted').
//   could_not_verify  - everything else: no mail server record, a domain that refuses mail, a catch-all domain, a refusal,
//                       or a lookup that did not finish.
// The only check that RUNS here is the DNS lookup, which can answer mx_found or could_not_verify and nothing else: a mail
// server record never becomes an accepted mailbox. This module opens no connection to anybody's mail server; there is no
// mailbox probe on this path (docs/SMTP-PROBING.md: public addresses use site / MX evidence, not a recipient SMTP check).
// It is given an address the company printed; it never builds or alters one.
import { emailDomainInvalid, recordedDeliverability } from '../outreach/contact-route.ts'

export const EMAIL_CHECK_STATES = ['mx_found', 'mailbox_accepted', 'could_not_verify'] as const
export type EmailCheckState = typeof EMAIL_CHECK_STATES[number]
export interface EmailCheck { state: EmailCheckState; label: string; note: string; checked_at: number | null }

export type MxLookup = (domain: string) => Promise<{ exchange: string; priority?: number }[]>

const LABEL: Record<EmailCheckState, string> = { mx_found: 'MX found', mailbox_accepted: 'Mailbox accepted', could_not_verify: 'Could not verify' }
const say = (state: EmailCheckState, note: string, at: number | null): EmailCheck => ({ state, label: LABEL[state], note, checked_at: at })
const MX_FOUND = 'The domain has a mail server. The mailbox itself was not checked.'

// Bound each DNS attempt; retry policy belongs to the caller's time and ownership budget.
const defaultMxLookup: MxLookup = async domain => {
  const { Resolver } = await import('node:dns/promises')
  return new Resolver({ timeout: 2000, tries: 1 }).resolveMx(domain)
}

// What one DNS mail-server question about a domain can answer, as a code (#2550: the lead base keeps it for every address, with its time).
//   mx               - the domain lists a mail server
//   null_mx          - RFC 7505: its one record has an empty exchange, which means the domain takes no mail
//   no_mx            - the domain exists and lists no mail server
//   no_domain        - the domain is not registered
//   not_mail_domain  - a name that can never take mail (an IP address, a reserved name); it is never looked up
//   lookup_failed    - the question did not finish: nothing is known, and it is asked again later
// The verdict is the word a recorded deliverability check uses (contact-route.ts): mx_found or no_mx; null when nothing can be recorded.
export type MxReason = 'mx' | 'null_mx' | 'no_mx' | 'no_domain' | 'not_mail_domain' | 'lookup_failed'
export interface DomainMx { verdict: 'mx_found' | 'no_mx' | null; reason: MxReason; checked_at: number }
const NOTE: Record<MxReason, string> = {
  mx: MX_FOUND, null_mx: 'The domain says it does not accept email.', no_mx: 'The domain publishes no mail server record.',
  no_domain: 'The domain of this address was not found.', not_mail_domain: 'This address is not on a domain that can receive email.',
  lookup_failed: 'The mail server lookup did not finish. Try again later.',
}

/** The DNS mail-server reading of one domain. `at` in seconds. A timeout is asked once more only while `retryTimeoutWhile` says so. */
export async function checkDomainMx(domain: string, lookup: MxLookup = defaultMxLookup, at: number = Math.floor(Date.now() / 1000),
  retryTimeoutWhile?: () => Promise<boolean>): Promise<DomainMx> {
  const read = (reason: MxReason): DomainMx => ({ verdict: reason === 'mx' ? 'mx_found' : reason === 'lookup_failed' ? null : 'no_mx', reason, checked_at: at })
  const name = domain.trim().toLowerCase().replace(/\.$/, '')
  if (!name || emailDomainInvalid(`mailbox@${name}`)) return read('not_mail_domain')
  let records: Awaited<ReturnType<MxLookup>>
  for (let attempt = 0; ; attempt++) {
    try { records = await lookup(name); break }
    catch (e) {
      const code = e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : ''
      if (code === 'ETIMEOUT' && attempt === 0 && await retryTimeoutWhile?.()) continue
      return read(code === 'ENOTFOUND' ? 'no_domain' : code === 'ENODATA' ? 'no_mx' : 'lookup_failed')
    }
  }
  if (!Array.isArray(records)) return read('lookup_failed')
  if (records.length === 0) return read('no_mx')
  const servers = records.filter(r => typeof r?.exchange === 'string' && r.exchange.replace(/\.$/, '').trim() !== '')
  return read(servers.length === 0 ? 'null_mx' : 'mx')
}

type PublishedMx = { verdict: 'mx_found' | 'no_mx' | null; note: string; checked_at: number }

// An address that can never take mail records no verdict (published-mail-routing.ts keeps nothing for it), unlike a domain reading.
export async function lookupPublishedMx(address: string, lookup: MxLookup = defaultMxLookup,
  at: number = Math.floor(Date.now() / 1000), retryTimeoutWhile?: () => Promise<boolean>): Promise<PublishedMx> {
  const domain = address.trim().split('@')[1] ?? ''
  const d = emailDomainInvalid(address) ? null : await checkDomainMx(domain, lookup, at, retryTimeoutWhile)
  const reason = d?.reason ?? 'not_mail_domain'
  return { verdict: reason === 'not_mail_domain' ? null : d!.verdict, note: NOTE[reason], checked_at: at }
}

/** The DNS mail-server check for one published address. Looks up the address's own domain, once. `at` in seconds. */
export async function checkPublishedMx(address: string, lookup?: MxLookup, at?: number): Promise<EmailCheck> {
  const result = await lookupPublishedMx(address, lookup, at)
  return say(result.verdict === 'mx_found' ? 'mx_found' : 'could_not_verify', result.note, result.checked_at)
}

/** The state of a check already recorded for this exact address (lead_enrichments kind 'deliverability'); null when none is. */
export function recordedEmailCheck(address: string, rows: Parameters<typeof recordedDeliverability>[1]): EmailCheck | null {
  const recorded = recordedDeliverability(address, rows)
  if (!recorded) return null
  switch (recorded.verdict) {
    case 'accepted': return say('mailbox_accepted', 'The mail server accepted this mailbox. That does not show who reads it.', recorded.at)
    case 'mx_found': return say('mx_found', MX_FOUND, recorded.at)
    case 'catch_all': return say('could_not_verify', 'The domain accepts any address, so this mailbox is not confirmed.', recorded.at)
    case 'no_mx': return say('could_not_verify', 'No mail server was found for the domain.', recorded.at)
    case 'rejected': return say('could_not_verify', 'The mail server did not accept this mailbox.', recorded.at)
    default: return null
  }
}

/** True when the recorded answer is about the mailbox itself, which a mail-server lookup cannot replace. */
export const mailboxAnswerRecorded = (address: string, rows: Parameters<typeof recordedDeliverability>[1]): boolean => {
  const v = recordedDeliverability(address, rows)?.verdict
  return v === 'accepted' || v === 'rejected'
}
