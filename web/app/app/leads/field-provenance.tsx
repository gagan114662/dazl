import { discoverContact, discoverSite, emailOnCompanySite, discoverLikelyEmail, discoverPosting, discoverRequestReply } from '../../../lib/discover/card.ts'
import { peopleSearchable } from '../../../lib/people/searchable-holds.ts'
import { domainBasisFor, emailsInText, publishedContact, type PublishedEmailLead } from '../../../lib/outreach/published-email.ts'

function webUrl(raw: string | null | undefined): URL | null {
  if (!raw) return null
  try {
    const url = new URL(raw)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url : null
  } catch {
    return null
  }
}

export function FieldSource({ field, source, testId }: { field: string; source?: string | null; testId?: string }) {
  const url = webUrl(source)
  return url
    ? <a className="underline underline-offset-2" href={url.href} target="_blank" rel="noopener noreferrer nofollow" data-testid={testId}>{field} source</a>
    : <span>{field} source unavailable</span>
}

type DisplayEmail = { address: string; source_url: string; display_only: true }
type WebsiteLead = Pick<PublishedEmailLead, 'enrichments'> & {
  company_domain: string | null
  company_first_published_email?: DisplayEmail | null
  source_kind?: string | null
  source_url?: string | null
  evidence_excerpt?: string | null
  confidence?: number | null
  human_confirmed_from?: string | null
  own_fetch_failure?: string | null
  review_reason?: string | null
  quarantined_at?: number | null
  evidence_purged_at?: number | null
  source_check?: { fetch_status: string; quote_match: boolean; company_named: boolean } | null
}

// A company page can be the original evidence without a separate contact record.
// Cite only that exact page, never a constructed homepage or third-party listing.
function discoveryPage(lead: WebsiteLead, domain: string) {
  if (lead.source_kind !== 'discover' || !lead.evidence_excerpt?.trim() || lead.own_fetch_failure
    || lead.review_reason || lead.quarantined_at != null || lead.evidence_purged_at != null) return null
  // Human confirmation clears review_reason but does not validate the original page.
  if (lead.human_confirmed_from || lead.confidence == null) return null
  const check = lead.source_check
  if (check && (check.fetch_status !== 'fetched' || !check.quote_match || !check.company_named)) return null
  const page = webUrl(lead.source_url)
  return page && discoverSite(page.hostname) === domain ? page.href : null
}

export function WebsiteProvenance({ lead }: { lead: WebsiteLead }) {
  const domain = discoverSite(lead.company_domain)
  if (!domain) return discoverRequestReply(lead as Parameters<typeof discoverRequestReply>[0]) ? null : <span className="text-[var(--ink-2)]">Company website unavailable</span>

  const basis = domainBasisFor(`website@${domain}`, lead.enrichments)
  const page = webUrl(basis.url)
  const pageHost = discoverSite(page?.hostname)
  const sameSite = pageHost === domain || pageHost?.endsWith(`.${domain}`)
  const stored = lead.enrichments?.find(row =>
    row.connector === 'discover' && row.kind === 'domain' && discoverSite(row.value) === domain)
  // Legacy crawl rows can cite a page on the saved site without an ownership classification.
  const basisSource = basis.domain === domain
    && (sameSite || basis.kind === 'linked' || basis.kind === 'link_text_only') ? page?.href : null

  // Discovery rows can have a saved contact page without a crawler domain-basis row.
  // Only a recorded page on the displayed site can support that website.
  const contactPages = [
    lead.company_first_published_email?.source_url,
    ...(lead.enrichments ?? []).filter(row =>
      row.connector === 'discover' && (row.kind === 'person' || row.kind === 'email')).map(row => row.source_url),
  ]
  const contactSource = contactPages.map(webUrl).find(url => {
    const host = url && discoverSite(url.hostname)
    return host === domain || host?.endsWith(`.${domain}`)
  })

  return <span className="inline-flex flex-wrap items-center gap-x-2 text-[var(--ink-2)]">
    <a className="pill pill-plain hover:border-[var(--ink-3)] min-h-11" href={`https://${domain}`} target="_blank" rel="noopener noreferrer nofollow" data-testid="lead-website">Website: {domain}</a>
    <FieldSource field="Website" source={webUrl(stored?.source_url)?.href ?? basisSource ?? contactSource?.href ?? discoveryPage(lead, domain)} />
  </span>
}

type EmailLead = PublishedEmailLead & {
  company_domain: string | null
  name?: string | null
  source_kind?: string | null
  company_first_published_email?: DisplayEmail | null
}

// Display-only evidence is bound to the company-first crawl's person, who
// need not be the buyer discovery selected for the same company.
const displayEmail = (lead: EmailLead) => lead.source_kind !== 'discover' && lead.company_first_published_email?.display_only === true
  ? lead.company_first_published_email : null

function emailEvidence(lead: EmailLead): { address: string; source: string | null | undefined } | null {
  if (lead.source_kind === 'discover') {
    const email = discoverContact(lead)?.email
    return email && emailOnCompanySite(email.address, email.source, lead.company_domain) ? email : null
  }

  const published = displayEmail(lead)
  if (published) return { address: published.address, source: published.source_url }
  const contact = publishedContact(lead)
  if (!contact || contact.purpose === 'non-sales') return null
  const matchingRows = (lead.enrichments ?? []).filter(row =>
    row.connector === 'sitecrawl' && row.kind === 'email' && row.value.trim().toLowerCase() === contact.email)
  const crawl = matchingRows.reduce<(typeof matchingRows)[number] | undefined>((latest, row) =>
    !latest || (row.retrieved_at ?? 0) > (latest.retrieved_at ?? 0) ? row : latest, undefined)
  if (crawl) return { address: contact.email, source: crawl.source_url }

  const context = lead.contact_context
  const citesAddress = (excerpt?: string | null) => {
    return emailsInText(excerpt ?? '').some(address => address.toLowerCase() === contact.email)
  }
  const contactSource = context && citesAddress(context.excerpt) ? webUrl(context.source_url)?.href : null
  const signalSource = citesAddress(lead.evidence_excerpt) ? lead.source_url : null
  return { address: contact.email, source: contactSource ?? signalSource }
}

function EmailProvenance({ email, displayOnly }: { email: NonNullable<ReturnType<typeof emailEvidence>>; displayOnly: boolean }) {
  return <div className="text-xs text-[var(--ink-2)] break-words" data-testid={displayOnly ? 'company-first-published-email' : 'published-work-email'}>
    Published work email{displayOnly ? ' (display only)' : ''}: {email.address}{' '}
    <FieldSource field="Email" source={email.source} />
  </div>
}

/** A person who asked for the service in a public post: say how to answer them, and link the post itself. */
export function RequestReply({lead}:{lead:Parameters<typeof discoverRequestReply>[0]}){
 const reply=discoverRequestReply(lead)
 return reply?<div className="text-xs text-[var(--ink-2)] break-words" data-testid="request-reply"><span className="text-[var(--ink)]">Asked for this in a public post.</span> <span data-testid="request-posted">{reply.posted}.</span> How to reply: {reply.text}{reply.post?<>{' '}<a className="underline text-[var(--ink)]" href={reply.post} target="_blank" rel="noopener noreferrer nofollow">Open the post</a></>:null}</div>:null
}
export function PostingDetails({lead}:{lead:Parameters<typeof discoverPosting>[0]}){
 const posting=discoverPosting(lead)
 return posting?<dl className="text-xs text-[var(--ink-2)] mt-2 space-y-1 break-words" data-testid="posting-details">
  {posting.gap&&<div><dt className="inline text-[var(--ink)]">Gap the posting states: </dt><dd className="inline" data-testid="posting-gap">“{posting.gap}”</dd></div>}
  {posting.tools.length>0&&<div><dt className="inline text-[var(--ink)]">Tools the posting names: </dt><dd className="inline" data-testid="posting-tools">{posting.tools.join(', ')}</dd></div>}
 </dl>:null
}
export function LikelyEmailProvenance({lead}:{lead:EmailLead}){
 const email=discoverLikelyEmail(lead)
 return email?<div className="text-xs text-[var(--ink-2)] break-words" data-testid="likely-email">Likely email: {email.address} <span>— not verified</span></div>:null
}
export function PublishedEmailProvenance({ lead }: { lead: EmailLead }) {
  const email = emailEvidence(lead)
  if (!email) return <div className="text-xs text-[var(--ink-2)]">Published work email unavailable</div>
  return <EmailProvenance email={email} displayOnly={!!displayEmail(lead)} />
}

type ResearchEmailLead = EmailLead & {
  review_reason?: string | null
  recipient_refused?: string | null
  email_cannot_receive_mail?: boolean
  quarantined_at?: number | null
}

export function ResearchPublishedEmail({ lead }: { lead: ResearchEmailLead }) {
  // Rows without a permitted preview still appear in the research list.
  if (lead.recipient_refused || lead.email_cannot_receive_mail || lead.quarantined_at != null) return null
  if (!displayEmail(lead) && !peopleSearchable(lead.review_reason)) return null
  const email = emailEvidence(lead)
  if (!email || !webUrl(email.source)) return null
  const address = email.address.trim().toLowerCase()
  if (lead.enrichments?.some(row => row.kind === 'email' && 'suppressed' in row &&
      row.suppressed && row.value.trim().toLowerCase() === address)) return null
  return <EmailProvenance email={email} displayOnly />
}
