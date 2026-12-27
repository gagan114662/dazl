import type { Db } from '../../lib/db/client.ts'

export const domain = 'example.org'
export const terms = { amount: '12500.75', currency: 'CAD', stage: 'Discovery', expectedClose: '2027-01-29' }

export async function savedCompany(db: Db, tenant: string) {
  await db.run("INSERT INTO scan_jobs (id,user_id,status,business_name,industry,location) VALUES (?,?,'running','Test workspace','-','-')", [tenant, tenant])
  await db.run(`INSERT INTO leads (id,scan_job_id,name,company,company_domain,signal,source_url,score,fit,human_confirmed_at)
    VALUES (?,?,'','Example Works',?,'Opened a second clinic',?,80,5,1)`, [tenant, tenant, domain, `https://${domain}/news`])
  await db.run("UPDATE scan_jobs SET status = 'done' WHERE id = ?", [tenant])
}
