// #1910 acceptance fixture, anonymized: a stored scan's shape (one finished job, its three discovery leads and the
// people, addresses and profiles found for them) with every company, person, address, profile, page and record id
// made up. Company sites and addresses use .example names; job-board and profile links keep their real hosts because
// the lead checks treat those hosts differently from a company's own page. Columns null on every stored row are omitted.
import type Database from 'better-sqlite3'
import { addEnrichment } from '../../lib/connectors/store.ts'

export const AUSTIN_JOB_ID = '00000000000000000000a001'
export const AUSTIN_QUERY = 'Marketing agencies in Austin, TX that are hiring'
export const AUSTIN_ICP = '{"summary":"small marketing agencies","who":[],"industries":["marketing agencies"],"sizes":[],"where":["Toronto"],"signals":["hiring SDRs"],"exclude":[]}'

export interface AustinLead { id: string; company: string; company_domain: string | null; name: string; signal: string; source_url: string; event_date: string | null; date_status: string; review_reason: string; evidence_excerpt: string }
export const AUSTIN_LEADS: AustinLead[] = [
  { id: '00000000000000000000b002', company: 'Larkspur Agency', company_domain: 'larkspur-agency.example', name: 'Robin Hale', signal: 'Hiring a Social Media Intern to join its PR team in Austin, Texas', source_url: 'https://larkspur-agency.example/were-hiring-social-media-intern-fall/', event_date: '2026-09-17', date_status: 'unverified', review_reason: 'source_review_required', evidence_excerpt: 'Larkspur Agency is hiring a Social Media Intern to join our PR team in Austin, Texas.' },
  { id: '00000000000000000000b001', company: 'Quillfern Media', company_domain: 'quillfernmedia.example', name: 'Jordan Ellery Vance', signal: 'Hiring an Account Manager/Brand Strategist in Austin, TX', source_url: 'https://www.indeed.com/viewjob?jk=000000000000b001', event_date: null, date_status: 'undated', review_reason: 'source_review_required', evidence_excerpt: 'Account Manager/Brand Strategist' },
  { id: '00000000000000000000b003', company: 'Brindlecove Search', company_domain: null, name: '', signal: 'Hiring a Strategic Account Manager for its Austin, TX office (hybrid)', source_url: 'https://www.ziprecruiter.com/c/Brindlecove-Search/Job/Strategic-Account-Manager/-in-Austin,TX?jid=000000000000b003', event_date: null, date_status: 'undated', review_reason: 'source_review_required', evidence_excerpt: 'Strategic Account Manager – Digital Marketing (Austin, TX – Hybrid)' },
]

export const AUSTIN_ENRICHMENTS = [
  { lead_id: '00000000000000000000b002', kind: 'person', value: 'Robin Hale, CEO', label: 'named on a public page', source_url: 'https://larkspur-agency.example/about/' },
  { lead_id: '00000000000000000000b002', kind: 'email', value: 'robin@larkspur-agency.example.invalid', label: 'published on a public page', source_url: 'https://partner-guide.example/wp-content/uploads/2024/11/MediaPartnerGuide_April_2025.pdf' },
  { lead_id: '00000000000000000000b002', kind: 'linkedin', value: 'https://www.linkedin.com/in/robin-hale-0000b002/', label: 'linked from a public page', source_url: 'https://larkspur-agency.example/about/' },
  { lead_id: '00000000000000000000b001', kind: 'person', value: 'Jordan Ellery Vance, Co-Founder & CEO', label: 'named on a public page', source_url: 'https://quillfernmedia.example/team/jordan-ellery-vance/' },
  { lead_id: '00000000000000000000b001', kind: 'email', value: 'jordan@quillfernmedia.example.invalid', label: 'published on a public page', source_url: 'https://quillfernmedia.example/team/jordan-ellery-vance/' },
  { lead_id: '00000000000000000000b001', kind: 'linkedin', value: 'https://www.linkedin.com/in/jordanellery-0000b001/', label: 'linked from a public page', source_url: 'https://quillfernmedia.example/team/jordan-ellery-vance/' },
]

export function seedAustinJob(db: Database.Database, tenant: string, now: number): void {
  db.prepare("INSERT INTO scan_jobs (id, user_id, business_name, industry, location, query, icp, status, candidates, verified, needs_review, created_at, finished_at) VALUES (?, ?, 'a B2B sales-automation SaaS', '(from request)', '-', ?, ?, 'running', 4, 0, 3, ?, ?)")
    .run(AUSTIN_JOB_ID, tenant, AUSTIN_QUERY, AUSTIN_ICP, now - 3600, now - 3500)
  db.prepare("UPDATE scan_jobs SET funded_by = 'trial', spend_reserved_usd = 0.2813, icp_inferred = 3 WHERE id = ?").run(AUSTIN_JOB_ID)
  const ins = db.prepare("INSERT INTO leads (id, scan_job_id, name, company, company_domain, contact, signal, source_url, evidence_excerpt, event_date, date_status, retrieved_at, dedup_key, review_reason, source_kind, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'discover', ?)")
  for (const l of AUSTIN_LEADS) ins.run(l.id, AUSTIN_JOB_ID, l.name, l.company, l.company_domain, l.signal, l.source_url, l.evidence_excerpt, l.event_date, l.date_status, now - 3500, `dedup-${l.id}`, l.review_reason, now - 3500)
  for (const e of AUSTIN_ENRICHMENTS) addEnrichment(db, tenant, e.lead_id, { connector: 'discover', kind: e.kind, value: e.value, label: e.label, confidence: null, source_url: e.source_url, source_date: '2026-11-26', retrieved_at: now - 3500 })
  db.prepare("UPDATE scan_jobs SET status = 'done' WHERE id = ?").run(AUSTIN_JOB_ID) // leads can only be added to a running job; prod's job is done
}
