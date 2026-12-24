// Renders the real LeadsTable for test/leads-table-status-2611.test.ts: three leads of one scan, the first with only a
// draft, the second with its email approved in Outreach, the third with no email.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import LeadsTable from '../../app/app/leads/leads-table.tsx'

const lead = (id: string, company: string, domain: string) => ({
  id, name: '', company, contact: `hello@${domain}`, company_domain: domain,
  signal: `${company} is hiring a dental receptionist`, source_url: `https://${domain}/careers`,
  evidence_excerpt: `${company} is hiring a dental receptionist`, score: 70, event_date: '2026-12-10', date_status: 'verified',
  confidence: 90, review_reason: null, fit: 4, intent: 4, action: 3, why: null, icp_match: null, enrichments: [], events: [],
})
const leads = [lead('a'.repeat(24), 'Harbourview Dental', 'harbourviewdental.example'), lead('b'.repeat(24), 'Lakeshore Dentistry', 'lakeshoredentistry.example'), lead('c'.repeat(24), 'Northgate Family Dental', 'northgatedental.example')]
process.stdout.write(JSON.stringify(renderToStaticMarkup(createElement(LeadsTable, { leads, tab: 'review', icpWho: '', drafted: new Set(['a'.repeat(24)]), approved: { ['b'.repeat(24)]: true } }))))
