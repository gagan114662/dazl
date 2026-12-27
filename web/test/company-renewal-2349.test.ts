import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import type { Db } from '../lib/db/client.ts'
import { listUpcomingRenewals, readCompanyRenewal, saveCompanyRenewal } from '../lib/scan/company-renewal.ts'
import { deleteTenant } from '../lib/tenant/lifecycle.ts'
import { bothEngines } from './helpers/engines.ts'

const workspace = { tenantId: 'seller', role: 'owner' } as const
const other = { tenantId: 'second', role: 'operator' } as const
const now = new Date('2026-12-27T23:59:00Z')

async function savedCompanies(db: Db, tenant: string, domains: string[]) {
  await db.run("INSERT INTO scan_jobs (id,user_id,status,business_name,industry,location) VALUES (?,?,'running','Test workspace','-','-')", [tenant, tenant])
  for (const domain of domains) {
    await db.run(`INSERT INTO leads (id,scan_job_id,company,company_domain,signal,source_url,score,fit,human_confirmed_at)
      VALUES (?,?,'Saved company',?,'Opened a second clinic',?,80,5,1)`, [`${tenant}:${domain}`, tenant, domain, `https://${domain}/news`])
  }
  await db.run("UPDATE scan_jobs SET status = 'done' WHERE id = ?", [tenant])
}

bothEngines('#2349 lists only this workspace’s renewals from today through day 90', async ({ db }) => {
  const dates = [
    ['outside.example', '2027-03-28'],
    ['boundary.example', '2027-03-27'],
    ['today.example', '2026-12-27'],
    ['overdue.example', '2026-12-26'],
  ]
  await savedCompanies(db, workspace.tenantId, dates.map(([domain]) => domain))
  await savedCompanies(db, other.tenantId, ['boundary.example'])
  assert.deepEqual(await listUpcomingRenewals(db, workspace.tenantId, now), [])
  for (const [domain, date] of dates) {
    assert.deepEqual(await saveCompanyRenewal(db, workspace, domain, date), { saved: true })
  }
  assert.deepEqual(await saveCompanyRenewal(db, other, 'boundary.example', '2027-01-10'), { saved: true })
  assert.deepEqual(await listUpcomingRenewals(db, workspace.tenantId, now), [
    { company_domain: 'today.example', renewal_date: '2026-12-27' },
    { company_domain: 'boundary.example', renewal_date: '2027-03-27' },
  ])
  assert.equal(await readCompanyRenewal(db, workspace.tenantId, 'outside.example'), '2027-03-28')
  assert.equal(await readCompanyRenewal(db, other.tenantId, 'outside.example'), null)
  assert.equal(await readCompanyRenewal(db, other.tenantId, 'boundary.example'), '2027-01-10')
})

bothEngines('#2349 retains one date per saved company and never changes it after erasure starts', async ({ db }) => {
  await savedCompanies(db, workspace.tenantId, ['example.org'])
  assert.deepEqual(await saveCompanyRenewal(db, workspace, 'example.org', '2027-01-10'), { saved: true })
  assert.deepEqual(await saveCompanyRenewal(db, workspace, 'www.example.org', '2027-02-10'), { saved: true })
  assert.deepEqual(await listUpcomingRenewals(db, workspace.tenantId, now), [
    { company_domain: 'example.org', renewal_date: '2027-02-10' },
  ])
  await deleteTenant(db, workspace.tenantId, { policy: { suppressions: 'erase' }, requestedBy: workspace.tenantId, until: 'requested' })
  const refused = await saveCompanyRenewal(db, workspace, 'example.org', '2027-03-10')
  assert.equal('status' in refused && refused.status, 404)
  assert.equal(await readCompanyRenewal(db, workspace.tenantId, 'example.org'), '2027-02-10')
})

bothEngines('#2349 advances the renewal window at workspace midnight, not UTC midnight', async ({ db }) => {
  await db.run('INSERT INTO users (id,email,password_hash,salt,timezone) VALUES (?,?,?,?,?)',
    [workspace.tenantId, ['calendar', 'example.test'].join('@'), 'unused', 'unused', 'America/Toronto'])
  await savedCompanies(db, workspace.tenantId, ['today.example', 'boundary.example'])
  assert.deepEqual(await saveCompanyRenewal(db, workspace, 'today.example', '2026-12-27'), { saved: true })
  assert.deepEqual(await saveCompanyRenewal(db, workspace, 'boundary.example', '2027-03-28'), { saved: true })
  assert.deepEqual(await listUpcomingRenewals(db, workspace.tenantId, new Date('2026-12-28T04:59:59Z')), [
    { company_domain: 'today.example', renewal_date: '2026-12-27' },
  ])
  assert.deepEqual(await listUpcomingRenewals(db, workspace.tenantId, new Date('2026-12-28T05:00:00Z')), [
    { company_domain: 'boundary.example', renewal_date: '2027-03-28' },
  ])
})

bothEngines('POST /api/companies/renewal #2349 authorizes against saved leads but persists and erases in the selected workspace store', async ({ schema }) => {
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', '--import', './test/helpers/net-fence.ts',
    '--loader', './test/helpers/tenant-route-loader.mjs', './test/helpers/company-renewal-route-2349-runtime.mts', ...(schema ? [schema] : [])], {
    cwd: new URL('../', import.meta.url), encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr || child.stdout || child.error?.message)
})
