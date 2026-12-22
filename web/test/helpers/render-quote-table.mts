import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import LeadsTable from '../../app/app/leads/leads-table.tsx'

const lead = {
  id: 'a'.repeat(24), name: '', company: 'Example Practice', contact: null, company_domain: 'example.test',
  signal: 'To connect with the Human Resources Manager about potential opportunities with Example Practice, please email Jordan.Lee@example.test. Buyer: alex.morgan@example.test.',
  source_url: 'https://example.test/careers', evidence_excerpt: 'alex.morgan@example.test', score: 70,
  event_date: null, date_status: null, confidence: 80, review_reason: null, fit: 4, intent: 3, action: 3, why: null, icp_match: null, source_kind: 'discover',
  enrichments: [
    { connector: 'discover', kind: 'person', value: 'Alex Morgan, Partner', label: 'named on a public page', source_url: 'https://example.test/team', source_date: '2026-10-20', confidence: null },
    { connector: 'discover', kind: 'email', value: 'alex.morgan@example.test', label: 'email verified on source page', source_url: 'https://example.test/team', source_date: '2026-10-20', confidence: null },
  ], events: [],
}
process.stdout.write(renderToStaticMarkup(createElement(LeadsTable, { leads: [lead], tab: 'review', icpWho: '', drafted: new Set<string>(), approved: {} })))
