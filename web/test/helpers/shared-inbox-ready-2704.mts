// Renders the real Ready pill (LeadHeatBadge, as the lead card and the Leads table show it) for test/shared-inbox-ready-2704.test.ts:
// one dated clinic lead whose site prints only info@ beside its named owner, the same lead with nobody named, and the same lead
// with the owner's own address. Made-up clinic, person and addresses.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { LeadHeatBadge } from '../../app/app/leads/lead-heat-badge.tsx'
import { COMPANY_INBOX_LABEL, PAGE_PROVEN_EMAIL_LABEL } from '../../lib/discover/card.ts'
import { acceptedMailbox } from './mailbox-evidence.ts'

const domain = 'harbourlanedental.example'
const person = { connector: 'discover', kind: 'person', value: 'Jordan Avery, Owner', label: 'named on a public page', source_url: `https://${domain}/team` }
const inbox = { connector: 'discover', kind: 'email', value: `info@${domain}`, label: COMPANY_INBOX_LABEL, source_url: `https://${domain}/` }
const own = { connector: 'discover', kind: 'email', value: `jordan.avery@${domain}`, label: PAGE_PROVEN_EMAIL_LABEL, source_url: `https://${domain}/team` }
const lead = (name: string, enrichments: object[]) => ({ source_kind: 'discover', name, company: 'Harbour Lane Dental', company_domain: domain,
  source_url: `https://${domain}/careers`, signal: 'Harbour Lane Dental is hiring a dental receptionist.', why: 'Harbour Lane Dental opened a second location.',
  fit: 4, intent: 4, confidence: 'high', event_date: new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10), event_date_proof: 'page_bound',
  date_status: 'verified', review_reason: null, enrichments })
const text = (l: ReturnType<typeof lead>) => renderToStaticMarkup(createElement(LeadHeatBadge, { lead: l as never, badgeOnly: true })).replace(/<[^>]+>/g, '')
process.stdout.write(JSON.stringify({
  owner: text(lead('Jordan Avery', [person, inbox, acceptedMailbox(inbox.value)])),
  nobody: text(lead('', [inbox, acceptedMailbox(inbox.value)])),
  ownAddress: text(lead('Jordan Avery', [person, inbox, own, acceptedMailbox(own.value)])),
}))
