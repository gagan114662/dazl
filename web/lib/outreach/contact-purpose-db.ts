import type Database from 'better-sqlite3'
import { readContactContext } from '../db/lead-source-reviews.ts'
import {classifyPurpose} from './published-email.ts'
import {readContextLabel,type ContactContext} from './contact-context.ts'
import {tableExists} from './send-budget.ts'
export function leadContactContext(db:Database.Database,tenant:string,lead:string):ContactContext|null {
 if(!tableExists(db,'source_reviews'))return null
 const r=db.prepare('SELECT r.input_json FROM source_reviews r JOIN leads l ON l.id=r.lead_id JOIN scan_jobs j ON j.id=l.scan_job_id AND j.id=r.job_id WHERE r.tenant_id=? AND r.lead_id=? AND j.user_id=? ORDER BY r.checked_at DESC, r.id DESC LIMIT 1').get(tenant,lead,tenant) as {input_json:string}|undefined
 return readContactContext(r?.input_json ?? '{}')
}
export function leadContactContexts(db: Database.Database, tenantId: string, ids: readonly string[]): Map<string, ContactContext | null> {
  const contexts = new Map<string, ContactContext | null>()
  if (!ids.length || !tableExists(db, 'source_reviews')) return contexts
  const keys = JSON.stringify(Object.fromEntries(ids.map(id => [id, true])))
  const rows = db.prepare(`SELECT r.lead_id, r.input_json FROM source_reviews r
    JOIN leads l ON l.id = r.lead_id AND l.scan_job_id = r.job_id
    JOIN scan_jobs j ON j.id = l.scan_job_id AND j.user_id = ?
    WHERE r.tenant_id = ? AND r.lead_id IN (SELECT key FROM json_each(?))
    ORDER BY r.checked_at DESC, r.id DESC`).all(tenantId, tenantId, keys) as { lead_id: string; input_json: string }[]
  for (const row of rows) if (!contexts.has(row.lead_id)) contexts.set(row.lead_id, readContactContext(row.input_json))
  return contexts
}

export function contactPurposeRestricted(db:Database.Database,tenant:string,lead:string,email:string):boolean {
 const l=db.prepare('SELECT l.contact,l.source_url,l.evidence_excerpt FROM leads l JOIN scan_jobs j ON j.id=l.scan_job_id WHERE l.id=? AND j.user_id=?').get(lead,tenant) as {contact:string|null;source_url:string;evidence_excerpt:string|null}|undefined
 if(!l)return false
 return restrictedContactFromRows(l, email, () => leadContactContext(db, tenant, lead), () => tableExists(db, 'lead_enrichments')
   ? db.prepare("SELECT value,label,source_url FROM lead_enrichments WHERE tenant_id=? AND lead_id=? AND connector='sitecrawl' AND kind='email'").all(tenant,lead) as EmailEvidence[]
   : [])
}

type PurposeLead = { contact: string | null; evidence_excerpt: string | null; source_url: string }
type EmailEvidence = { value: string; label?: string | null; source_url?: string | null }
export function restrictedContactFromRows(
  lead: PurposeLead, email: string, context: () => ContactContext | null, addresses: () => readonly EmailEvidence[],
): boolean {
  if (classifyPurpose(email).purpose === 'non-sales') return true
  const address = email.trim().toLowerCase()
  if (lead.contact?.trim().toLowerCase() === address &&
      classifyPurpose(email, context() ?? { excerpt: lead.evidence_excerpt ?? '', source_url: lead.source_url }).purpose === 'non-sales') return true
  return addresses().some(r => r.value.trim().toLowerCase() === address &&
    classifyPurpose(email, readContextLabel(r.label ?? null, r.source_url ?? '')).purpose === 'non-sales')
}
