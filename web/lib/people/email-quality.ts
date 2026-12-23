// #2550 step 3: what dazl can say about a published address before any search asks for it, from free checks only. Each address keeps
//   kind        person  - its local part carries the name of the person its source names beside it (nameBound, the lead card's rule)
//               role    - a shared or function desk (isGenericInbox, classifyPurpose): it reaches a desk, not a named buyer
//               unnamed - neither: it may be someone's own, but nobody named binds it
//   own_domain  it is on the company's own website domain
//   mx          the DNS mail-server reading of its domain and when it was taken (checkDomainMx)
//   source, seen_at  the page or listing that printed it, and when that was read (seconds)
// The address is the one its source printed. Nothing here builds or alters an address, and nothing here contacts a mail server or sends mail.
import { isGenericInbox, nameBound } from '../outreach/generic-inbox.ts'
import { classifyPurpose, PUBLISHED_EMAIL_RE } from '../outreach/published-email.ts'
import { emailOnCompanySite } from '../discover/card.ts'
import { registrable } from '../evals/contract.ts'
import { isPersonName } from './job-title-name.ts'
import { checkDomainMx, type DomainMx, type MxLookup } from './email-check.ts'

export type AddressKind = 'person' | 'role' | 'unnamed'
export interface PublishedAddress { email: string; website?: string | null; person?: string | null; source: string; seen_at: number }
export interface AddressQuality { email: string; domain: string; kind: AddressKind; own_domain: boolean; source: string; seen_at: number }
export interface DomainReading extends DomainMx { domain: string }

// A listing may print its website without a scheme (harbourhotel.example), as the company base reads it too (ops/company_base.py site_of).
const siteDomain = (website: unknown): string | null => {
  if (typeof website !== 'string' || !website.trim()) return null
  const url = website.includes('://') ? website.trim() : `https://${website.trim()}`
  try { const u = new URL(url); return u.protocol === 'https:' || u.protocol === 'http:' ? registrable(u.hostname) : null } catch { return null }
}

/** The free reading of one published address; null when it is not one whole address or does not say where and when it was read. */
export function classifyAddress(a: PublishedAddress): AddressQuality | null {
  const email = typeof a.email === 'string' ? a.email.trim().toLowerCase() : ''
  if (!PUBLISHED_EMAIL_RE.test(email) || typeof a.source !== 'string' || !a.source.trim() || !Number.isFinite(a.seen_at) || a.seen_at <= 0) return null
  const [local, domain] = email.split('@') as [string, string]
  const role = isGenericInbox(email) || classifyPurpose(email).purpose === 'non-sales'
  const person = !role && isPersonName(a.person) && nameBound(local, a.person!)
  const site = siteDomain(a.website)
  return { email, domain, kind: role ? 'role' : person ? 'person' : 'unnamed', own_domain: !!site && emailOnCompanySite(email, null, site), source: a.source.trim(), seen_at: a.seen_at }
}

export interface CheckDomainsOptions {
  lookup?: MxLookup
  concurrency?: number
  now?: () => number
  /** Readings kept from earlier runs. A finished reading younger than maxAgeDays is reused with its own date. */
  known?: ReadonlyMap<string, DomainReading>
  maxAgeDays?: number
  /** Called once for each new finished reading, so a run that stops keeps what it learned. */
  onReading?: (r: DomainReading) => void
}

/** The mail-server reading of each distinct domain, each asked once and at most `concurrency` at a time. */
export async function checkDomains(domains: Iterable<string>, o: CheckDomainsOptions = {}): Promise<Map<string, DomainReading>> {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000)), maxAge = (o.maxAgeDays ?? 30) * 86_400
  const out = new Map<string, DomainReading>(), asking = new Set<string>()
  for (const raw of domains) {
    const domain = raw.trim().toLowerCase()
    if (out.has(domain) || asking.has(domain)) continue
    const kept = o.known?.get(domain)
    if (kept && kept.verdict !== null && now() - kept.checked_at < maxAge) out.set(domain, kept)
    else asking.add(domain)
  }
  const todo = [...asking]
  let next = 0
  const worker = async () => {
    while (next < todo.length) {
      const domain = todo[next++]!
      const r: DomainReading = { domain, ...await checkDomainMx(domain, o.lookup, now()) }
      out.set(domain, r)
      if (r.verdict !== null) o.onReading?.(r)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(o.concurrency ?? 32, todo.length)) }, worker))
  return out
}

export interface AnnotateCounts {
  lines: number; refused: number; addresses: number; domains: number; looked_up: number
  kind: Record<AddressKind, number>; own_domain: number; mx: { mx_found: number; no_mx: number; unchecked: number }
}

/** Reads a contacts file line by line (JSON: email, website, person, source, seen_at and any other fields, kept as they are) and writes each
 *  readable line back with its `quality`, in order, in chunks so a large file never sits in memory whole; `write` may return a promise
 *  to hold the next line until the output has room. The counts carry no address. */
export async function annotateContacts(lines: AsyncIterable<string>, write: (line: string) => void | Promise<unknown>, o: CheckDomainsOptions & { chunk?: number } = {}): Promise<AnnotateCounts> {
  const counts: AnnotateCounts = { lines: 0, refused: 0, addresses: 0, domains: 0, looked_up: 0, kind: { person: 0, role: 0, unnamed: 0 }, own_domain: 0, mx: { mx_found: 0, no_mx: 0, unchecked: 0 } }
  const known = new Map(o.known ?? []), seen = new Set<string>()
  let batch: { row: Record<string, unknown>; quality: AddressQuality }[] = []
  const flush = async () => {
    const readings = await checkDomains(batch.map(b => b.quality.domain), { ...o, known })
    for (const [domain, r] of readings) {
      seen.add(domain)
      if (known.get(domain) === r) continue
      counts.looked_up++
      if (r.verdict !== null) known.set(domain, r)
    }
    for (const { row, quality } of batch) {
      const mx = readings.get(quality.domain)!
      counts.mx[mx.verdict ?? 'unchecked']++
      await write(JSON.stringify({ ...row, quality: { ...quality, mx: { verdict: mx.verdict, reason: mx.reason, checked_at: mx.checked_at } } }))
    }
    batch = []
  }
  for await (const line of lines) {
    if (!line.trim()) continue
    counts.lines++
    let row: Record<string, unknown> | null = null
    try { const v = JSON.parse(line); row = v && typeof v === 'object' && !Array.isArray(v) ? v : null } catch { row = null }
    const quality = row ? classifyAddress(row as unknown as PublishedAddress) : null
    if (!row || !quality) { counts.refused++; continue }
    counts.addresses++; counts.kind[quality.kind]++; if (quality.own_domain) counts.own_domain++
    batch.push({ row, quality })
    if (batch.length >= (o.chunk ?? 20_000)) await flush()
  }
  if (batch.length) await flush()
  counts.domains = seen.size
  return counts
}
